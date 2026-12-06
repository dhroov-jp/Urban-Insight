"""Backend evaluation for saved-location traffic, AQI, and UrbanPulse alerts."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from uuid import uuid4

from .. import db
from ..config import settings
from ..routers.urban import fetch_aqi_observation, fetch_traffic_observation

logger = logging.getLogger("urbaninsight.alerts")

TRAFFIC_HYSTERESIS_PERCENT = 5.0
AQI_HYSTERESIS_POINTS = 10.0
PROVIDER_CACHE_MAX_AGE = timedelta(minutes=10)
AQI_OBSERVATION_MAX_AGE = timedelta(hours=2)
_provider_semaphore = asyncio.Semaphore(5)


def _parse_timestamp(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _is_fresh(value: Optional[str], max_age: timedelta, now: datetime) -> bool:
    parsed = _parse_timestamp(value)
    return bool(parsed and parsed <= now + timedelta(minutes=5) and now - parsed <= max_age)


async def _provider_observation(
    metric: str,
    latitude: float,
    longitude: float,
) -> dict[str, Any]:
    async with _provider_semaphore:
        if metric == "traffic":
            return await fetch_traffic_observation(latitude, longitude)
        return await fetch_aqi_observation(latitude, longitude)


def _evaluate_provider_metric(
    target: dict[str, Any],
    metric: str,
    response: dict[str, Any],
    now: datetime,
) -> bool:
    if response.get("status") != "ok" or response.get("is_mock") is not False:
        return False
    fetched_at = response.get("fetched_at")
    if not _is_fresh(fetched_at, PROVIDER_CACHE_MAX_AGE, now):
        return False

    if metric == "traffic":
        value = response.get("congestion_percentage")
        observed_at = response.get("observed_at") or fetched_at
        threshold = float(target["traffic_threshold"])
        hysteresis = TRAFFIC_HYSTERESIS_PERCENT
        source = response.get("source") or "TomTom Traffic Flow API"
        data_status = "ESTIMATED"
        cooldown = settings.ALERT_TRAFFIC_COOLDOWN_MINUTES * 60
        if response.get("observed_at") and not _is_fresh(response["observed_at"], PROVIDER_CACHE_MAX_AGE, now):
            return False
    else:
        value = response.get("aqi")
        observed_at = response.get("observed_at")
        threshold = float(target["air_quality_threshold"])
        hysteresis = AQI_HYSTERESIS_POINTS
        source = response.get("source") or "World Air Quality Index (WAQI)"
        data_status = "LIVE"
        cooldown = settings.ALERT_AQI_COOLDOWN_MINUTES * 60
        if not _is_fresh(observed_at, AQI_OBSERVATION_MAX_AGE, now):
            return False

    if not isinstance(value, (int, float)) or not 0 <= value <= (100 if metric == "traffic" else 500):
        return False

    return db.update_alert_condition(
        target=target,
        alert_type=metric,
        value=float(value),
        threshold=threshold,
        hysteresis=hysteresis,
        source=source,
        observed_at=observed_at,
        fetched_at=fetched_at,
        data_status=data_status,
        cooldown_seconds=cooldown,
    )


async def evaluate_saved_locations(
    owner_id: Optional[str] = None,
    limit: Optional[int] = None,
) -> dict[str, int]:
    max_locations = limit or settings.ALERT_EVALUATION_MAX_LOCATIONS_PER_RUN
    targets = db.list_alert_evaluation_targets(
        owner_id=owner_id,
        limit=max_locations,
    )
    now = datetime.now(timezone.utc)
    provider_tasks: dict[tuple[str, str, str], asyncio.Task[dict[str, Any]]] = {}

    def task_for(metric: str, target: dict[str, Any]) -> asyncio.Task[dict[str, Any]]:
        key = (metric, f"{target['latitude']:.5f}", f"{target['longitude']:.5f}")
        if key not in provider_tasks:
            provider_tasks[key] = asyncio.create_task(
                _provider_observation(metric, target["latitude"], target["longitude"])
            )
        return provider_tasks[key]

    scheduled: list[tuple[dict[str, Any], str, asyncio.Task[dict[str, Any]]]] = []
    for target in targets:
        if target["traffic_enabled"]:
            scheduled.append((target, "traffic", task_for("traffic", target)))
        if target["air_quality_enabled"]:
            scheduled.append((target, "air_quality", task_for("air_quality", target)))

    generated = 0
    failures = 0
    completed: set[tuple[str, str]] = set()
    for target, metric, task in scheduled:
        state_key = (target["owner_id"], target["id"])
        try:
            response = await task
            if _evaluate_provider_metric(target, metric, response, now):
                generated += 1
        except Exception as error:
            failures += 1
            logger.warning(
                "saved_location_alert_provider_failed location_id=%s metric=%s error_type=%s",
                target["id"],
                metric,
                type(error).__name__,
            )
        completed.add(state_key)

    for target in targets:
        if target["urbanpulse_enabled"]:
            try:
                since = db.get_urbanpulse_alert_cursor(target["owner_id"], target["id"]) or target["created_at"]
                reports = db.list_new_urbanpulse_alert_reports(
                    target,
                    since,
                    float(target["urbanpulse_radius_km"]),
                    limit=50,
                )
                for report in reports:
                    if db.create_urbanpulse_personal_alert(target, report):
                        generated += 1
                db.update_urbanpulse_alert_cursor(
                    target["owner_id"],
                    target["id"],
                    now.isoformat(),
                )
            except Exception as error:
                failures += 1
                logger.warning(
                    "saved_location_urbanpulse_alert_failed location_id=%s error_type=%s",
                    target["id"],
                    type(error).__name__,
                )
                continue
            completed.add((target["owner_id"], target["id"]))

    for owner, location_id in completed:
        db.touch_alert_evaluation(owner, location_id, now.isoformat())
    return {
        "locations_evaluated": len(completed),
        "alerts_created": generated,
        "provider_failures": failures,
    }


async def run_scheduled_alert_evaluation() -> None:
    token = str(uuid4())
    job_name = "saved_location_alert_evaluation"
    lease_seconds = max(60, (settings.ALERT_EVALUATION_INTERVAL_MINUTES - 1) * 60)
    if not db.acquire_scheduled_job_lease(job_name, token, lease_seconds=lease_seconds):
        logger.info("saved_location_alert_evaluation_skipped reason=lease_held")
        return
    try:
        result = await evaluate_saved_locations(
            limit=settings.ALERT_EVALUATION_MAX_LOCATIONS_PER_RUN,
        )
        logger.info(
            "saved_location_alert_evaluation_complete locations=%d alerts=%d provider_failures=%d",
            result["locations_evaluated"],
            result["alerts_created"],
            result["provider_failures"],
        )
    except Exception as error:
        logger.error("saved_location_alert_evaluation_failed error_type=%s", type(error).__name__)
    finally:
        db.release_scheduled_job_lease(job_name, token)
