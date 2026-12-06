from __future__ import annotations

import math
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field, field_validator
from shapely.errors import GEOSException
from shapely.geometry import shape


class DateRangeInput(BaseModel):
    """Optional explicit overrides for the two search windows.

    If omitted entirely, the backend searches the most recent cloud-free
    scene within `lookback_days` for "after", and a cloud-free scene near
    `baseline_offset_days` before that for "before".
    """
    lookback_days: int = Field(default=60, ge=1, le=365)
    baseline_offset_days: int = Field(default=180, ge=7, le=1095)
    baseline_window_days: int = Field(default=45, ge=1, le=180)
    max_cloud_cover: float = Field(default=20.0, ge=0, le=100)


class ConstructionCheckRequest(BaseModel):
    """Input for POST /api/construction/check.

    `aoi` accepts either a GeoJSON Polygon/Feature geometry, or a bounding
    box as [minLon, minLat, maxLon, maxLat].
    """
    aoi: dict[str, Any] | list[float] = Field(
        ..., description="GeoJSON Polygon geometry/Feature, or [minLon, minLat, maxLon, maxLat] bbox"
    )
    date_range: Optional[DateRangeInput] = None
    ndbi_change_threshold: Optional[float] = Field(default=None, ge=0, le=1)
    force_refresh: bool = Field(default=False, description="Skip cache and re-run the analysis")

    @field_validator("aoi")
    @classmethod
    def validate_aoi(cls, v):
        if isinstance(v, list):
            if len(v) != 4:
                raise ValueError("bbox AOI must be [minLon, minLat, maxLon, maxLat]")
            if any(not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) for value in v):
                raise ValueError("bbox coordinates must be finite numbers")
            min_lon, min_lat, max_lon, max_lat = v
            if not (-180 <= min_lon < max_lon <= 180 and -90 <= min_lat < max_lat <= 90):
                raise ValueError("bbox coordinates are outside valid bounds or have zero area")
            return v
        if isinstance(v, dict):
            geom = v.get("geometry", v)
            if not isinstance(geom, dict) or geom.get("type") not in ("Polygon", "MultiPolygon"):
                raise ValueError("GeoJSON AOI must be a Polygon or MultiPolygon (or a Feature wrapping one)")
            coordinates = geom.get("coordinates")
            if not isinstance(coordinates, list):
                raise ValueError("GeoJSON coordinates must be an array")
            polygons = [coordinates] if geom["type"] == "Polygon" else coordinates
            if not polygons or len(polygons) > 20:
                raise ValueError("GeoJSON must contain between 1 and 20 polygons")
            vertex_count = 0
            for polygon in polygons:
                if not isinstance(polygon, list) or not polygon:
                    raise ValueError("Each polygon must contain at least one linear ring")
                for ring in polygon:
                    if not isinstance(ring, list) or len(ring) < 4:
                        raise ValueError("Each linear ring must contain at least four positions")
                    if ring[0] != ring[-1]:
                        raise ValueError("GeoJSON linear rings must be closed")
                    vertex_count += len(ring)
                    for position in ring:
                        if (
                            not isinstance(position, list)
                            or len(position) not in (2, 3)
                            or any(
                                not isinstance(value, (int, float))
                                or isinstance(value, bool)
                                or not math.isfinite(value)
                                for value in position
                            )
                        ):
                            raise ValueError("GeoJSON positions must contain finite coordinates")
                        if not (-180 <= position[0] <= 180 and -90 <= position[1] <= 90):
                            raise ValueError("GeoJSON coordinates are outside valid bounds")
            if vertex_count > 5000:
                raise ValueError("GeoJSON AOI cannot exceed 5000 positions")
            try:
                parsed = shape(geom)
            except (TypeError, ValueError, GEOSException) as exc:
                raise ValueError("GeoJSON geometry is malformed") from exc
            if parsed.is_empty or not parsed.is_valid or parsed.area <= 0:
                raise ValueError("GeoJSON geometry must be valid and have non-zero area")
            return v
        raise ValueError("aoi must be a GeoJSON geometry/Feature or a 4-element bbox")


class SceneInfo(BaseModel):
    date: str
    cloud_cover: float
    scene_id: str


class ChangeStats(BaseModel):
    change_area_m2: float
    change_area_pct_of_aoi: float
    mean_ndbi_change: float
    max_ndbi_change: float
    polygon_count: int


class ConstructionCheckResponse(BaseModel):
    aoi_hash: str
    cached: bool
    status: Literal["ok", "no_scenes_found"]
    score: float = Field(description="0-100 construction activity score for the AOI")
    change_geojson: dict[str, Any]
    stats: Optional[ChangeStats] = None
    before_scene: Optional[SceneInfo] = None
    after_scene: Optional[SceneInfo] = None
    before_thumbnail_url: Optional[str] = None
    after_thumbnail_url: Optional[str] = None
    message: Optional[str] = None


from enum import Enum

class LightingClassification(str, Enum):
    NORMAL = "Normally lit"
    DIMMER = "Dimmer than usual"
    CHRONIC = "Chronically under-lit"
    NOT_EVALUATED = "Not evaluated - natural area"

class LightingCheckResponse(BaseModel):
    status: Literal["ok", "demo", "no_data"]
    classification: LightingClassification
    date_used: Optional[str] = None
    radiance_value: Optional[float] = None
    baseline_average: Optional[float] = None
    is_baseline_seeded: bool = False
    is_mock: bool = False
    source: str = "NASA VIIRS Black Marble"
    fetched_at: Optional[str] = None
    history: list[dict] = []
    message: str = "Based on satellite pass: N/A · ~500m resolution · compared to this area's 90-day average"
