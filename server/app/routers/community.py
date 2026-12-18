from datetime import datetime, timedelta, timezone
import math
from typing import Any, Literal, Optional
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from .. import db
from ..config import settings
from ..security import enforce_rate_limit, require_anonymous_session
from ..services.image_sanitizer import (
    InvalidImageError,
    PayloadTooLargeError,
    sanitize_uploaded_image,
)
from ..services.media_storage import get_media_storage

router = APIRouter(prefix="/api/community", tags=["urbanpulse"])

Category = Literal[
    "road_damage",
    "traffic_congestion",
    "water_leakage",
    "drainage_flooding",
    "garbage_waste",
    "streetlight_failure",
    "construction_obstruction",
    "public_safety",
    "public_transport",
    "other_civic_issue",
]
Status = Literal["SUBMITTED", "UNDER_REVIEW", "ACKNOWLEDGED", "IN_PROGRESS", "RESOLVED", "REJECTED"]
LegacyFeature = Literal["traffic", "pollution", "construction", "lighting", "crime", "travel", "reservoirs", "other"]
_FEATURE_BY_CATEGORY = {
    "road_damage": "other",
    "traffic_congestion": "traffic",
    "water_leakage": "reservoirs",
    "drainage_flooding": "reservoirs",
    "garbage_waste": "other",
    "streetlight_failure": "lighting",
    "construction_obstruction": "construction",
    "public_safety": "crime",
    "public_transport": "travel",
    "other_civic_issue": "other",
}
_MULTIPART_REPORT_FIELDS = frozenset({
    "title",
    "category",
    "description",
    "latitude",
    "longitude",
    "location_name",
    "incident_at",
    "photo",
})

class PublicRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

class ReportCreate(PublicRequest):
    title: str = Field(min_length=3, max_length=120)
    category: Category
    description: str = Field(min_length=10, max_length=1000)
    latitude: float = Field(ge=-90, le=90, allow_inf_nan=False)
    longitude: float = Field(ge=-180, le=180, allow_inf_nan=False)
    location_name: Optional[str] = Field(default=None, max_length=160)
    incident_at: Optional[str] = Field(default=None, max_length=64)

    @field_validator("title")
    @classmethod
    def normalize_title(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not 3 <= len(cleaned) <= 120:
            raise ValueError("title must contain 3 to 120 non-whitespace characters")
        return cleaned

    @field_validator("description")
    @classmethod
    def normalize_description(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not 10 <= len(cleaned) <= 1000:
            raise ValueError("description must contain 10 to 1000 non-whitespace characters")
        return cleaned

    @field_validator("location_name")
    @classmethod
    def clean_location_name(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = " ".join(value.split())
        return cleaned or None

    @field_validator("incident_at")
    @classmethod
    def validate_incident_at(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        normalized = f"{cleaned[:-1]}+00:00" if cleaned.endswith("Z") else cleaned
        try:
            parsed = datetime.fromisoformat(normalized)
        except ValueError as exc:
            raise ValueError("incident_at must be a valid ISO date/time") from exc
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        now = datetime.now(timezone.utc)
        if parsed.year < 2000 or parsed > now + timedelta(days=1):
            raise ValueError("incident_at is outside the allowed date range")
        return parsed.astimezone(timezone.utc).isoformat()

class VoteCreate(PublicRequest):
    vote: Literal["confirm", "disagree"]

class StatusUpdate(PublicRequest):
    status: Status
    note: Optional[str] = Field(default=None, max_length=300)

    @field_validator("note")
    @classmethod
    def clean_note(cls, value: Optional[str]) -> Optional[str]:
        return " ".join(value.split()) or None if value is not None else None

class ReplyCreate(PublicRequest):
    message: str = Field(min_length=2, max_length=300)

    @field_validator("message")
    @classmethod
    def clean_message(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if len(cleaned) < 2:
            raise ValueError("message must contain at least 2 non-whitespace characters")
        return cleaned

def _safe_validation_error(exc: ValidationError) -> HTTPException:
    errors = [
        {"loc": list(err.get("loc", ())), "msg": err.get("msg", "Invalid input"), "type": err.get("type", "value_error")}
        for err in exc.errors()
    ]
    return HTTPException(status_code=422, detail=errors)

def _session_actor_id(session: dict[str, str]) -> str:
    return f"session:{session['session_id']}"

@router.get("/reports")
def reports(
    feature_type: Optional[LegacyFeature] = Query(default=None),
    category: Optional[Category] = Query(default=None),
    status: Optional[Literal["OPEN", "SUBMITTED", "UNDER_REVIEW", "ACKNOWLEDGED", "IN_PROGRESS", "RESOLVED", "REJECTED"]] = Query(default=None),
    search: Optional[str] = Query(default=None, min_length=1, max_length=100),
    sort: Literal["latest", "most_supported", "recently_resolved"] = Query(default="latest"),
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    south: Optional[float] = Query(default=None, ge=-90, le=90),
    west: Optional[float] = Query(default=None, ge=-180, le=180),
    north: Optional[float] = Query(default=None, ge=-90, le=90),
    east: Optional[float] = Query(default=None, ge=-180, le=180),
    latitude: Optional[float] = Query(default=None, ge=-90, le=90),
    longitude: Optional[float] = Query(default=None, ge=-180, le=180),
    radius_km: float = Query(default=10, gt=0, le=100),
):
    coordinates = (south, west, north, east, latitude, longitude, radius_km)
    if any(value is not None and not math.isfinite(value) for value in coordinates):
        raise HTTPException(status_code=422, detail="Coordinates and radius must be finite numbers.")
    if search is not None:
        search = search.strip()
        if not search:
            raise HTTPException(status_code=422, detail="Search cannot be blank.")
    bbox_values = (south, west, north, east)
    if any(value is not None for value in bbox_values):
        if any(value is None for value in bbox_values) or south >= north or west >= east:
            raise HTTPException(status_code=422, detail="Provide a valid south, west, north, east bounding box.")
        bbox = (south, west, north, east)
    else:
        bbox = None
    if (latitude is None) != (longitude is None):
        raise HTTPException(status_code=422, detail="Provide both latitude and longitude for nearby reports.")
    nearby = (latitude, longitude, radius_km) if latitude is not None and longitude is not None else None

    items, total = db.query_community_reports(
        feature_type,
        limit,
        offset=offset,
        category=category,
        status=status,
        search=search,
        sort=sort,
        bbox=bbox,
        nearby=nearby,
    )
    return {
        "reports": items,
        "total": total,
        "limit": limit,
        "offset": offset,
        "next_offset": offset + len(items) if offset + len(items) < total else None,
        "source": "COMMUNITY REPORTS",
        "fetched_at": datetime.now(timezone.utc).isoformat(),
    }

@router.post("/reports", status_code=201)
async def create_report(
    request: Request,
    session: dict[str, str] = Depends(require_anonymous_session),
):
    enforce_rate_limit(
        request,
        "community_report",
        settings.RATE_LIMIT_COMMUNITY_REPORTS_PER_HOUR,
        3600,
    )

    content_type = request.headers.get("content-type", "").lower()
    photo_meta: dict[str, Any] = {
        "photo_media_key": None,
        "photo_mime_type": None,
        "photo_width": None,
        "photo_height": None,
    }
    storage = get_media_storage()

    if content_type.startswith("multipart/form-data"):
        form = await request.form()
        unknown_fields = [key for key in form.keys() if key not in _MULTIPART_REPORT_FIELDS]
        if unknown_fields:
            raise HTTPException(
                status_code=422,
                detail=[{"loc": ["body", field], "msg": "Extra inputs are not permitted", "type": "extra_forbidden"} for field in unknown_fields],
            )
        raw_fields: dict[str, Any] = {}
        for key in ("title", "category", "description", "latitude", "longitude", "location_name", "incident_at"):
            if key in form:
                value = form.get(key)
                if not isinstance(value, str):
                    raise HTTPException(status_code=422, detail=[{"loc": ["body", key], "msg": "Invalid field type", "type": "value_error"}])
                raw_fields[key] = value
        try:
            payload = ReportCreate(**raw_fields)
        except ValidationError as exc:
            raise _safe_validation_error(exc) from exc

        photo_field = form.get("photo")
        if photo_field is not None:
            if not hasattr(photo_field, "read"):
                if isinstance(photo_field, str) and not photo_field.strip():
                    photo_field = None
                else:
                    raise HTTPException(status_code=422, detail="Invalid photo attachment.")
            if photo_field is not None:
                try:
                    chunks: list[bytes] = []
                    total_bytes = 0
                    while True:
                        chunk = await photo_field.read(64 * 1024)
                        if not chunk:
                            break
                        total_bytes += len(chunk)
                        if total_bytes > settings.URBANPULSE_MAX_PHOTO_BYTES:
                            raise HTTPException(
                                status_code=413,
                                detail={"code": "PHOTO_TOO_LARGE", "message": "Photo exceeds the maximum allowed size of 8 MB."},
                            )
                        chunks.append(chunk)
                    raw_bytes = b"".join(chunks)
                    filename = getattr(photo_field, "filename", None)
                    mime_type = getattr(photo_field, "content_type", None)
                    if raw_bytes or (filename and filename.strip()):
                        try:
                            sanitized = sanitize_uploaded_image(
                                raw_bytes,
                                filename=filename,
                                content_type=mime_type,
                                max_bytes=settings.URBANPULSE_MAX_PHOTO_BYTES,
                            )
                        except PayloadTooLargeError as exc:
                            raise HTTPException(
                                status_code=413,
                                detail={"code": "PHOTO_TOO_LARGE", "message": str(exc)},
                            ) from exc
                        except InvalidImageError as exc:
                            raise HTTPException(
                                status_code=422,
                                detail={"code": "INVALID_IMAGE", "message": str(exc)},
                            ) from exc
                        media_key = storage.save(sanitized.data, sanitized.extension)
                        photo_meta = {
                            "photo_media_key": media_key,
                            "photo_mime_type": sanitized.mime_type,
                            "photo_width": sanitized.width,
                            "photo_height": sanitized.height,
                        }
                finally:
                    await photo_field.close()
    else:
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="Request body must be valid JSON.") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=422, detail="Request body must be a JSON object.")
        try:
            payload = ReportCreate(**body)
        except ValidationError as exc:
            raise _safe_validation_error(exc) from exc

    now = datetime.now(timezone.utc)
    report = {
        "id": str(uuid4()),
        "anonymous_id": _session_actor_id(session),
        "session_id": session["session_id"],
        "session_display_id": session["display_id"],
        "feature_type": _FEATURE_BY_CATEGORY[payload.category],
        **payload.model_dump(),
        "incident_at": payload.incident_at or now.isoformat(),
        "message": payload.description,
        "created_at": now.isoformat(),
        "expires_at": (now + timedelta(days=36500)).isoformat(),
        **photo_meta,
    }
    saved_key = photo_meta["photo_media_key"]
    try:
        created = db.create_community_report(report)
    except Exception:
        if saved_key:
            storage.delete(saved_key)
        raise

    if created is None:
        if saved_key:
            storage.delete(saved_key)
        raise HTTPException(status_code=409, detail="A matching report was recently submitted.")

    public_report = db._public_community_report(created)
    return {"report": public_report, "report_id": public_report["id"]}

@router.get("/reports/{report_id}")
def get_report(report_id: UUID):
    report = db.get_community_report(str(report_id))
    if report is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    return {"report": report}

@router.get("/reports/{report_id}/photo")
def get_report_photo(report_id: UUID):
    meta = db.get_community_report_photo_meta(str(report_id))
    if meta is None:
        raise HTTPException(status_code=404, detail="Report photo not found.")
    try:
        data = get_media_storage().read(meta["photo_media_key"])
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Report photo not found.") from exc
    if data is None:
        raise HTTPException(status_code=404, detail="Report photo not found.")
    return Response(
        content=data,
        media_type=meta["photo_mime_type"] or "application/octet-stream",
        headers={
            "Cache-Control": "public, max-age=86400",
            "Content-Disposition": "inline",
            "X-Content-Type-Options": "nosniff",
        },
    )

@router.get("/reports/{report_id}/status-history")
def get_report_status_history(report_id: UUID):
    if db.get_community_report(str(report_id)) is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    return {
        "history": [
            {**event, "changed_by": "system" if event["changed_by"] == "system" else "moderator"}
            for event in db.community_report_status_history(str(report_id))
        ]
    }

@router.post("/reports/{report_id}/support")
def support_report(
    report_id: UUID,
    request: Request,
    session: dict[str, str] = Depends(require_anonymous_session),
):
    enforce_rate_limit(
        request,
        "community_vote",
        settings.RATE_LIMIT_COMMUNITY_VOTES_PER_MINUTE,
        60,
    )
    actor_id = _session_actor_id(session)
    result = db.support_community_report(str(report_id), actor_id)
    if result == "not_found":
        raise HTTPException(status_code=404, detail="Report not found.")
    if result == "own_report":
        raise HTTPException(status_code=403, detail="You cannot support your own report.")
    if result == "duplicate":
        raise HTTPException(status_code=409, detail="You have already supported this report.")
    report = db.get_community_report(str(report_id))
    return {"status": "recorded", "support_count": report["support_count"]}

@router.patch("/reports/{report_id}/status")
def update_report_status(
    report_id: UUID,
    payload: StatusUpdate,
    request: Request,
):
    principal = getattr(request.state, "moderator_principal", None)
    if not isinstance(principal, dict) or principal.get("role") not in {"moderator", "admin"}:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "MODERATION_DISABLED",
                "message": "Official status updates are disabled until a trusted moderator authentication mechanism is configured.",
            },
        )
    try:
        updated = db.update_community_report_status(
            str(report_id),
            payload.status,
            str(principal.get("id", "moderator")),
            payload.note,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail="This report cannot move to the requested status.") from exc
    if updated is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    return {"report": updated}

@router.post("/reports/{report_id}/vote")
def vote(
    report_id: UUID,
    payload: VoteCreate,
    request: Request,
    session: dict[str, str] = Depends(require_anonymous_session),
):
    enforce_rate_limit(
        request,
        "community_vote",
        settings.RATE_LIMIT_COMMUNITY_VOTES_PER_MINUTE,
        60,
    )
    actor_id = _session_actor_id(session)
    try:
        recorded = db.vote_on_community_report(str(report_id), actor_id, payload.vote)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail="You cannot vote on your own report.") from exc
    if recorded is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    if not recorded:
        raise HTTPException(status_code=409, detail="A vote has already been recorded for this report.")
    report = db.get_community_report(str(report_id))
    return {
        "status": "recorded",
        "report_id": str(report_id),
        "vote": payload.vote,
        "confirmations": report["confirmations"],
        "disagreements": report["disagreements"],
    }

@router.post("/reports/{report_id}/replies", status_code=201)
def reply(
    report_id: UUID,
    payload: ReplyCreate,
    request: Request,
    session: dict[str, str] = Depends(require_anonymous_session),
):
    enforce_rate_limit(
        request,
        "community_reply",
        settings.RATE_LIMIT_COMMUNITY_REPLIES_PER_HOUR,
        3600,
    )
    result = {
        "id": str(uuid4()),
        "report_id": str(report_id),
        "anonymous_id": _session_actor_id(session),
        "message": payload.message,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        result = db.add_community_reply(result)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Report not found.") from exc
    result.pop("anonymous_id", None)
    return {"reply": result}
