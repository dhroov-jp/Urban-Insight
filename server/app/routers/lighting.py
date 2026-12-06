from datetime import datetime, timezone

from fastapi import APIRouter, Query, Request
from ..models import LightingCheckResponse, LightingClassification
from .. import db
from ..config import settings
from ..security import enforce_rate_limit

router = APIRouter()

@router.get("/check", response_model=LightingCheckResponse)
def check_lighting(
    request: Request,
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
):
    enforce_rate_limit(request, "provider_lookup", settings.RATE_LIMIT_PROVIDER_PER_MINUTE, 60)
    fetched_at = datetime.now(timezone.utc).isoformat()
    nearest_lake = db.get_nearest_lake(lat, lng)
    if nearest_lake:
        return LightingCheckResponse(
            status="ok",
            classification=LightingClassification.NOT_EVALUATED,
            fetched_at=fetched_at,
            message=f"Not evaluated — {nearest_lake} is water and has no street-lighting baseline.",
        )

    # 1. Find nearest grid cells (3x3 window -> up to 9 nearest grids)
    grids = db.get_nearest_lighting_grids(lat, lng, limit=9)
    if not grids:
        return LightingCheckResponse(
            status="no_data",
            classification=LightingClassification.NOT_EVALUATED,
            fetched_at=fetched_at,
            message="No lighting data available for this region."
        )
        
    # Check if the closest one is natural
    closest = grids[0]
    if closest["land_use_class"] == "natural":
        return LightingCheckResponse(
            status="ok",
            classification=LightingClassification.NOT_EVALUATED,
            fetched_at=fetched_at,
            message="Not evaluated — natural area (e.g., park, water, mangroves)."
        )
        
    real_readings_by_date: dict[str, list[float]] = {}
    demo_readings_by_date: dict[str, list[float]] = {}

    # Sample the closest grid cell first so local drops aren't diluted across a 3x3 region;
    # fall back to neighboring cells only if the closest cell has no cloud-free readings.
    for g in grids:
        readings = db.get_lighting_readings(g["grid_id"], days=90)
        added = False
        for r in readings:
            if r["is_cloudy"]:
                continue
            d = r["date"]
            destination = demo_readings_by_date if r.get("is_seeded", False) else real_readings_by_date
            destination.setdefault(d, []).append(r["radiance"])
            added = True
        if g["grid_id"] == closest["grid_id"] and added:
            break
            
    if not real_readings_by_date and not demo_readings_by_date:
        return LightingCheckResponse(
            status="no_data",
            classification=LightingClassification.NOT_EVALUATED,
            fetched_at=fetched_at,
            message="No cloud-free lighting data available in the past 90 days."
        )
        
    is_mock = not real_readings_by_date
    readings_by_date = demo_readings_by_date if is_mock else real_readings_by_date
    avg_by_date = {d: sum(values) / len(values) for d, values in readings_by_date.items()}
    sorted_dates = sorted(avg_by_date.keys(), reverse=True)
    latest_date = sorted_dates[0]
    latest_rad = avg_by_date[latest_date]
    history = [
        {
            "date": d,
            "radiance": round(avg_by_date[d], 2),
            "is_seeded": is_mock,
        }
        for d in sorted_dates
    ]

    response_status = "demo" if is_mock else "ok"
    source_label = "Seeded demo data" if is_mock else "NASA VIIRS Black Marble"

    baseline_dates = sorted_dates[1:]
    if not baseline_dates:
        return LightingCheckResponse(
            status="demo" if is_mock else "no_data",
            classification=LightingClassification.NOT_EVALUATED,
            date_used=latest_date,
            radiance_value=round(latest_rad, 2),
            is_baseline_seeded=is_mock,
            is_mock=is_mock,
            source=source_label,
            fetched_at=fetched_at,
            history=history,
            message=(
                "Seeded sample data does not have enough historical days to calculate a 90-day baseline."
                if is_mock
                else "A real satellite reading is available, but there is not enough historical data to calculate a baseline."
            ),
        )

    baseline_avg = sum(avg_by_date[d] for d in baseline_dates) / len(baseline_dates)
    if baseline_avg <= 0:
        return LightingCheckResponse(
            status="demo" if is_mock else "no_data",
            classification=LightingClassification.NOT_EVALUATED,
            date_used=latest_date,
            radiance_value=round(latest_rad, 2),
            baseline_average=round(baseline_avg, 2),
            is_baseline_seeded=is_mock,
            is_mock=is_mock,
            source=source_label,
            fetched_at=fetched_at,
            history=history,
            message="The historical radiance baseline is not positive, so lighting adequacy cannot be assessed.",
        )

    recent_values = [avg_by_date[d] for d in sorted_dates[:5]]
    if len(recent_values) >= 3 and sum(value < baseline_avg * 0.80 for value in recent_values) >= 3:
        classification = LightingClassification.CHRONIC
    elif latest_rad < baseline_avg * 0.92:
        classification = LightingClassification.DIMMER
    else:
        classification = LightingClassification.NORMAL

    return LightingCheckResponse(
        status=response_status,
        classification=classification,
        date_used=latest_date,
        radiance_value=round(latest_rad, 2),
        baseline_average=round(baseline_avg, 2),
        is_baseline_seeded=is_mock,
        is_mock=is_mock,
        source=source_label,
        fetched_at=fetched_at,
        history=history,
        message=(
            f"Based on seeded sample pass: {latest_date} · ~500m resolution · compared to this area's 90-day average"
            if is_mock
            else f"Based on satellite pass: {latest_date} · ~500m resolution · compared to this area's 90-day average"
        ),
    )
