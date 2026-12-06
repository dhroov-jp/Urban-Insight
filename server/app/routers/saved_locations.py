"""Private saved locations and in-app alert history for anonymous sessions."""

import math
from datetime import datetime, timezone
from typing import Any, Optional
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .. import db
from ..config import settings
from ..security import enforce_rate_limit, require_anonymous_session
from ..services.alert_evaluator import evaluate_saved_locations

router = APIRouter(tags=["saved-locations-alerts"], dependencies=[Depends(require_anonymous_session)])


class PublicRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SavedLocationCreate(PublicRequest):
    name: str = Field(min_length=1, max_length=60)
    latitude: float = Field(ge=-90, le=90, allow_inf_nan=False)
    longitude: float = Field(ge=-180, le=180, allow_inf_nan=False)
    description: Optional[str] = Field(default=None, max_length=160)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not 1 <= len(cleaned) <= 60:
            raise ValueError("name must contain 1 to 60 non-whitespace characters")
        return cleaned

    @field_validator("description")
    @classmethod
    def clean_description(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = " ".join(value.split())
        return cleaned[:160] or None


class SavedLocationUpdate(PublicRequest):
    name: Optional[str] = Field(default=None, min_length=1, max_length=60)
    latitude: Optional[float] = Field(default=None, ge=-90, le=90, allow_inf_nan=False)
    longitude: Optional[float] = Field(default=None, ge=-180, le=180, allow_inf_nan=False)
    description: Optional[str] = Field(default=None, max_length=160)

    @field_validator("name", "latitude", "longitude", mode="before")
    @classmethod
    def required_patch_values_cannot_be_null(cls, value: Any) -> Any:
        if value is None:
            raise ValueError("value must not be null")
        return value

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("name must not be blank")
        return cleaned

    @field_validator("description")
    @classmethod
    def clean_description(cls, value: Optional[str]) -> Optional[str]:
        return " ".join(value.split())[:160] or None if value is not None else None


class AlertPreferencesUpdate(PublicRequest):
    traffic_enabled: bool = True
    traffic_threshold: float = Field(default=70, ge=1, le=100, allow_inf_nan=False)
    air_quality_enabled: bool = True
    air_quality_threshold: int = Field(default=150, ge=50, le=500)
    urbanpulse_enabled: bool = True
    urbanpulse_radius_km: float = Field(default=5, ge=0.1, le=100, allow_inf_nan=False)
    paused: bool = False


def _session_id(request: Request, response: Response) -> str:
    session = getattr(request.state, "anonymous_session", None)
    if not isinstance(session, dict):
        raise HTTPException(status_code=401, detail="An active anonymous session ID is required.")
    return f"session:{session['session_id']}"


def _rate_limit(request: Request) -> None:
    enforce_rate_limit(
        request,
        "saved_locations",
        settings.RATE_LIMIT_SAVED_LOCATIONS_PER_MINUTE,
        60,
    )


def _public_alert(alert: dict) -> dict:
    result = {
        key: alert[key]
        for key in (
            "id", "location_id", "location_name", "latitude", "longitude",
            "alert_type", "title", "explanation", "measured_value",
            "trigger_condition", "source", "observed_at", "created_at",
            "data_status", "source_event_id", "is_read",
        )
        if key in alert
    }
    if "is_read" in result:
        result["is_read"] = bool(result["is_read"])
    return result


@router.get("/api/saved-locations")
def list_locations(request: Request, response: Response):
    owner_id = _session_id(request, response)
    return {"locations": db.list_saved_locations(owner_id)}


@router.post("/api/saved-locations", status_code=201)
def create_location(payload: SavedLocationCreate, request: Request, response: Response):
    _rate_limit(request)
    owner_id = _session_id(request, response)
    created = db.create_saved_location(owner_id, {
        "id": str(uuid4()),
        **payload.model_dump(),
    })
    if created is None:
        raise HTTPException(status_code=409, detail="A saved location already exists near these coordinates.")
    return {"location": created}


@router.patch("/api/saved-locations/{location_id}")
def update_location(
    location_id: UUID,
    payload: SavedLocationUpdate,
    request: Request,
    response: Response,
):
    _rate_limit(request)
    owner_id = _session_id(request, response)
    fields = payload.model_dump(exclude_unset=True)
    if ("latitude" in fields) != ("longitude" in fields):
        raise HTTPException(status_code=422, detail="Provide latitude and longitude together.")
    updated = db.update_saved_location(owner_id, str(location_id), fields)
    if updated is None:
        if db.get_saved_location(owner_id, str(location_id)):
            raise HTTPException(status_code=409, detail="A saved location already exists near these coordinates.")
        raise HTTPException(status_code=404, detail="Saved location not found.")
    return {"location": updated}


@router.delete("/api/saved-locations/{location_id}")
def delete_location(location_id: UUID, request: Request, response: Response):
    _rate_limit(request)
    owner_id = _session_id(request, response)
    if not db.delete_saved_location(owner_id, str(location_id)):
        raise HTTPException(status_code=404, detail="Saved location not found.")
    return {"status": "deleted"}


@router.put("/api/saved-locations/{location_id}/preferences")
def update_location_preferences(
    location_id: UUID,
    payload: AlertPreferencesUpdate,
    request: Request,
    response: Response,
):
    _rate_limit(request)
    owner_id = _session_id(request, response)
    updated = db.update_saved_location_preferences(
        owner_id,
        str(location_id),
        payload.model_dump(),
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="Saved location not found.")
    return {"location": updated}


@router.get("/api/alerts")
def alert_history(
    request: Request,
    response: Response,
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    unread_only: bool = False,
):
    owner_id = _session_id(request, response)
    alerts, total, unread_count = db.list_personal_alert_history(
        owner_id,
        limit=limit,
        offset=offset,
        unread_only=unread_only,
    )
    return {
        "alerts": [_public_alert(alert) for alert in alerts],
        "total": total,
        "unread_count": unread_count,
        "limit": limit,
        "offset": offset,
        "next_offset": offset + len(alerts) if offset + len(alerts) < total else None,
    }


@router.patch("/api/alerts/{alert_id}/read")
def mark_alert_read(alert_id: UUID, request: Request, response: Response):
    owner_id = _session_id(request, response)
    if not db.mark_personal_alert_read(owner_id, str(alert_id)):
        raise HTTPException(status_code=404, detail="Alert not found.")
    return {"status": "read"}


@router.post("/api/alerts/read-all")
def mark_all_alerts_read(request: Request, response: Response):
    owner_id = _session_id(request, response)
    return {"status": "read", "updated": db.mark_all_personal_alerts_read(owner_id)}


@router.delete("/api/alerts/{alert_id}")
def remove_alert(alert_id: UUID, request: Request, response: Response):
    owner_id = _session_id(request, response)
    if not db.hide_personal_alert(owner_id, str(alert_id)):
        raise HTTPException(status_code=404, detail="Alert not found.")
    return {"status": "removed"}


@router.post("/api/alerts/evaluate")
async def evaluate_alerts(request: Request, response: Response):
    enforce_rate_limit(
        request,
        "saved_location_alert_evaluation",
        settings.RATE_LIMIT_ALERT_EVALUATIONS_PER_HOUR,
        3600,
    )
    owner_id = _session_id(request, response)
    return await evaluate_saved_locations(owner_id=owner_id, limit=5)
