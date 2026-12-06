"""Private report creation, history, retrieval, deletion, and PDF export."""

import logging
import re
from typing import Any, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from .. import db
from ..config import settings
from ..security import enforce_rate_limit, require_anonymous_session
from ..services.aoi import AOITooLargeError, to_shapely, validate_aoi_size
from ..services.report_builder import build_pdf, build_report_snapshot

logger = logging.getLogger("urbaninsight.reports")
router = APIRouter(tags=["reports"], dependencies=[Depends(require_anonymous_session)])

ReportModule = Literal[
    "regional_matrix",
    "population_density",
    "crime_indicators",
    "lighting",
    "construction_activity",
    "reservoirs",
    "urbanpulse",
]


class ReportArea(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=80)
    latitude: float = Field(ge=-90, le=90, allow_inf_nan=False)
    longitude: float = Field(ge=-180, le=180, allow_inf_nan=False)
    selection_type: Literal["point", "polygon"] = "point"
    boundary: Optional[dict[str, Any]] = None

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Area name must not be blank.")
        return cleaned

    @model_validator(mode="after")
    def validate_polygon(self):
        if self.selection_type == "point":
            if self.boundary is not None:
                raise ValueError("Point selections cannot include a polygon boundary.")
            return self
        if not self.boundary:
            raise ValueError("Polygon areas require their selected boundary.")
        try:
            geometry = to_shapely(self.boundary)
            validate_aoi_size(geometry)
        except (ValueError, AOITooLargeError) as error:
            raise ValueError(f"Invalid report boundary: {error}") from error
        if geometry.geom_type != "Polygon" or not geometry.is_valid:
            raise ValueError("Report boundary must be one valid Polygon.")
        return self


class ReportCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=1, max_length=120)
    description: Optional[str] = Field(default=None, max_length=1000)
    areas: list[ReportArea] = Field(min_length=1, max_length=5)
    modules: list[ReportModule] = Field(min_length=1, max_length=7)

    @field_validator("title")
    @classmethod
    def clean_title(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Report title must not be blank.")
        return cleaned

    @field_validator("description")
    @classmethod
    def clean_description(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("modules")
    @classmethod
    def unique_modules(cls, value: list[ReportModule]) -> list[ReportModule]:
        if len(set(value)) != len(value):
            raise ValueError("Each report module may be selected only once.")
        return value

    @model_validator(mode="after")
    def unique_areas(self):
        ids = [area.id for area in self.areas]
        coordinates = [(round(area.latitude, 5), round(area.longitude, 5)) for area in self.areas]
        if len(set(ids)) != len(ids):
            raise ValueError("Report area identifiers must be unique.")
        if len(set(coordinates)) != len(coordinates):
            raise ValueError("Duplicate geographic areas are not allowed.")
        return self


def _owner_id(request: Request, response: Response) -> str:
    session = getattr(request.state, "anonymous_session", None)
    if not isinstance(session, dict):
        raise HTTPException(status_code=401, detail="An active anonymous session ID is required.")
    return f"session:{session['session_id']}"


def _rate_limit(request: Request) -> None:
    enforce_rate_limit(request, "reports", settings.RATE_LIMIT_REPORTS_PER_HOUR, 3600)


@router.post("/api/reports", status_code=201)
async def create_report(payload: ReportCreate, request: Request, response: Response):
    _rate_limit(request)
    owner_id = _owner_id(request, response)
    snapshot = await build_report_snapshot(payload.model_dump(), owner_id)
    db.save_generated_report(owner_id, snapshot)
    return {"report": snapshot}


@router.get("/api/reports")
def list_reports(
    request: Request,
    response: Response,
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
):
    owner_id = _owner_id(request, response)
    reports, total = db.list_generated_reports(owner_id, limit=limit, offset=offset)
    return {
        "reports": reports,
        "total": total,
        "limit": limit,
        "offset": offset,
        "next_offset": offset + len(reports) if offset + len(reports) < total else None,
    }


@router.get("/api/reports/{report_id}")
def get_report(report_id: UUID, request: Request, response: Response):
    owner_id = _owner_id(request, response)
    report = db.get_generated_report(owner_id, str(report_id))
    if report is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    return {"report": report}


@router.delete("/api/reports/{report_id}")
def remove_report(report_id: UUID, request: Request, response: Response):
    owner_id = _owner_id(request, response)
    if not db.delete_generated_report(owner_id, str(report_id)):
        raise HTTPException(status_code=404, detail="Report not found.")
    return {"status": "deleted"}


@router.get("/api/reports/{report_id}/pdf")
def download_report_pdf(report_id: UUID, request: Request, response: Response):
    owner_id = _owner_id(request, response)
    report = db.get_generated_report(owner_id, str(report_id))
    if report is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    try:
        pdf = build_pdf(report)
    except (ValueError, TypeError, KeyError) as error:
        logger.error(
            "report_pdf_failed report_id=%s error_type=%s",
            report_id,
            type(error).__name__,
        )
        raise HTTPException(status_code=500, detail="Unable to render this report as PDF.") from error
    filename = re.sub(r"[^A-Za-z0-9_-]+", "-", report["title"]).strip("-_")[:60] or "urbaninsight-report"
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}.pdf"'},
    )
