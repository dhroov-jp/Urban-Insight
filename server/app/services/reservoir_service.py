import json
import logging
import asyncio
import math
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .. import db
from ..config import settings
from .scraper import scrape_lake_readings, scrape_lake_readings_fallback

logger = logging.getLogger("urbaninsight.reservoir_service")

RESERVOIR_NAMES = {
    "Bhatsa",
    "Upper Vaitarna",
    "Middle Vaitarna",
    "Modak Sagar",
    "Tansa",
    "Vihar",
    "Tulsi",
}

CAPACITIES_ML = {
    "Bhatsa": 717037,
    "Upper Vaitarna": 227047,
    "Middle Vaitarna": 193530,
    "Modak Sagar": 128925,
    "Tansa": 145080,
    "Vihar": 27698,
    "Tulsi": 8046,
}

CACHE_PATH = Path(settings.DATABASE_PATH).parent / "reservoir_latest.json"
SOURCE_NAME = "BMC Hydraulic Engineer's Department / Master Control Centre, Bhandup Complex"
_refresh_lock = asyncio.Lock()
_last_failed_refresh_at = 0.0
_last_refresh_error: str | None = None


def _safe_source_url(value: str) -> str:
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError:
        return ""
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        return ""
    host = parts.hostname
    if port:
        host = f"{host}:{port}"
    query = urlencode([
        (key, value)
        for key, value in parse_qsl(parts.query, keep_blank_values=True)
        if not re.search(r"(?:key|token|secret|password|auth|credential)", key, re.IGNORECASE)
    ])
    return urlunsplit((parts.scheme, host, parts.path, query, ""))


def classify_status(percentage: float) -> str:
    if percentage >= 90:
        return "Healthy"
    if percentage >= 70:
        return "Moderate"
    if percentage >= 40:
        return "Watch"
    return "Critical"


def _report_timestamp(report_date: str) -> str:
    if "T" in report_date:
        return report_date
    return f"{report_date}T06:00:00+05:30"


def _normalize_readings(readings: list[dict[str, Any]], last_updated: str) -> list[dict[str, Any]]:
    normalized = []
    for reading in readings:
        name = reading.get("reservoirName") or reading.get("lake_name")
        if name not in RESERVOIR_NAMES:
            continue
        storage = reading.get("storageML", reading.get("content_ml"))
        capacity = reading.get("capacityML", reading.get("full_capacity_ml", CAPACITIES_ML[name]))
        percentage = reading.get("percentage", reading.get("percent_stock"))
        if storage is None or capacity is None:
            continue
        if percentage is None:
            percentage = round(float(storage) / float(capacity) * 100, 2)
        normalized.append({
            "reservoirName": name,
            "storageML": round(float(storage), 2),
            "capacityML": round(float(capacity), 2),
            "percentage": round(float(percentage), 2),
            "waterLevel": reading.get("waterLevel"),
            "rainfall24h": reading.get("rainfall24h", reading.get("rainfall_mm_24hr")),
            "rainfallSeason": reading.get("rainfallSeason"),
            "change24h": reading.get("change24h"),
            "status": classify_status(float(percentage)),
            "lastUpdated": last_updated,
        })
    return normalized


def _normalize_snapshot(payload: dict[str, Any], source_url: str) -> dict[str, Any]:
    report_date = payload.get("lastUpdated") or payload.get("date")
    if not report_date:
        raise ValueError("BMC report did not include a report date")
    last_updated = _report_timestamp(str(report_date))

    readings = _normalize_readings(payload.get("readings", []), last_updated)
    if {reading["reservoirName"] for reading in readings} != RESERVOIR_NAMES:
        raise ValueError("BMC report did not contain all seven Mumbai reservoirs")

    total_storage = round(sum(reading["storageML"] for reading in readings), 2)
    total_capacity = round(sum(reading["capacityML"] for reading in readings), 2)
    return {
        "source": payload.get("source", SOURCE_NAME),
        "sourceUrl": _safe_source_url(source_url or payload.get("sourceUrl", "")),
        "lastUpdated": last_updated,
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "overallUsefulStoragePercent": round(total_storage / total_capacity * 100, 2),
        "totalUsefulStorageML": total_storage,
        "totalUsefulCapacityML": total_capacity,
        "readings": readings,
    }


def _load_cache() -> dict[str, Any] | None:
    try:
        snapshot = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
        return snapshot if isinstance(snapshot, dict) else None
    except (FileNotFoundError, json.JSONDecodeError, OSError, UnicodeError) as error:
        logger.warning("Unable to read reservoir cache error_type=%s", type(error).__name__)
        return None


def _is_valid_snapshot(snapshot: dict[str, Any] | None) -> bool:
    last_updated = snapshot.get("lastUpdated") if snapshot else None
    if not snapshot or not isinstance(snapshot.get("readings"), list) or not isinstance(last_updated, str) or not last_updated:
        return False
    try:
        datetime.fromisoformat(last_updated.replace("Z", "+00:00"))
        normalized = _normalize_readings(snapshot["readings"], str(snapshot.get("lastUpdated") or ""))
    except (AttributeError, TypeError, ValueError, ZeroDivisionError):
        return False
    return (
        {reading["reservoirName"] for reading in normalized} == RESERVOIR_NAMES
        and all(
            math.isfinite(reading["storageML"])
            and math.isfinite(reading["capacityML"])
            and reading["capacityML"] > 0
            and math.isfinite(reading["percentage"])
            for reading in normalized
        )
    )


def _is_recent_snapshot(snapshot: dict[str, Any] | None) -> bool:
    if not _is_valid_snapshot(snapshot):
        return False
    fetched_at = snapshot.get("fetchedAt")
    if not isinstance(fetched_at, str):
        return False
    try:
        timestamp = datetime.fromisoformat(fetched_at.replace("Z", "+00:00"))
        if timestamp.tzinfo is None:
            timestamp = timestamp.replace(tzinfo=timezone.utc)
    except ValueError:
        return False
    age_seconds = (datetime.now(timezone.utc) - timestamp.astimezone(timezone.utc)).total_seconds()
    return 0 <= age_seconds < settings.RESERVOIR_REFRESH_INTERVAL_SECONDS


def _save_cache(snapshot: dict[str, Any]) -> None:
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    CACHE_PATH.write_text(json.dumps(snapshot, indent=2), encoding="utf-8")


def _persist_snapshot_history(snapshot: dict[str, Any]) -> None:
    source_url = str(snapshot.get("sourceUrl") or "").strip()
    last_updated = str(snapshot.get("lastUpdated") or "").strip()
    readings = snapshot.get("readings") or []
    if not source_url or not last_updated or not readings:
        return
    report_date = last_updated[:10]
    try:
        datetime.strptime(report_date, "%Y-%m-%d")
    except ValueError:
        return
    rows = [
        {
            "lake_name": item["reservoirName"],
            "percent_stock": item["percentage"],
            "content_ml": item["storageML"],
            "rainfall_mm_24hr": float(item.get("rainfall24h") or 0.0),
        }
        for item in readings
        if item.get("reservoirName") in RESERVOIR_NAMES
    ]
    if not rows:
        return
    try:
        db.save_scraped_readings(rows, report_date, source_url)
    except Exception as error:
        logger.warning("Unable to persist reservoir history error_type=%s", type(error).__name__)


def _with_status(snapshot: dict[str, Any], source_status: str, error: str | None = None) -> dict[str, Any]:
    result = dict(snapshot)
    result["readings"] = _normalize_readings(result.get("readings", []), result.get("lastUpdated", ""))
    result["totalUsefulStorageML"] = round(sum(reading["storageML"] for reading in result["readings"]), 2)
    result["totalUsefulCapacityML"] = round(sum(reading["capacityML"] for reading in result["readings"]), 2)
    if result["totalUsefulCapacityML"]:
        result["overallUsefulStoragePercent"] = round(result["totalUsefulStorageML"] / result["totalUsefulCapacityML"] * 100, 2)
    result["sourceStatus"] = source_status
    result["source"] = result.get("source", SOURCE_NAME)
    result["sourceUrl"] = _safe_source_url(result.get("sourceUrl") or settings.RESERVOIR_SCRAPER_URL)
    result["error"] = error
    return result


async def get_latest_reservoir_snapshot() -> dict[str, Any]:
    global _last_failed_refresh_at, _last_refresh_error
    source_url = settings.RESERVOIR_SCRAPER_URL.strip()
    fallback_url = settings.RESERVOIR_FALLBACK_URL.strip()
    cache = _load_cache()

    if not source_url or source_url.endswith("/mock-source"):
        message = "No live BMC reservoir source is configured. Showing the last successful snapshot."
        return _with_status(cache, "cached", message) if _is_valid_snapshot(cache) else _with_status({"readings": []}, "unavailable", message)

    if _is_recent_snapshot(cache):
        return _with_status(cache, "cached")

    def cached_after_recent_failure(snapshot: dict[str, Any] | None) -> dict[str, Any] | None:
        if (
            _last_failed_refresh_at
            and time.monotonic() - _last_failed_refresh_at < settings.RESERVOIR_REFRESH_INTERVAL_SECONDS
        ):
            message = _last_refresh_error or "Reservoir source refresh was recently attempted."
            if _is_valid_snapshot(snapshot):
                return _with_status(snapshot, "cached", message)
            return _with_status({"readings": []}, "unavailable", message)
        return None

    recent_failure_result = cached_after_recent_failure(cache)
    if recent_failure_result is not None:
        return recent_failure_result

    async with _refresh_lock:
        cache = _load_cache()
        if _is_recent_snapshot(cache):
            return _with_status(cache, "cached")
        recent_failure_result = cached_after_recent_failure(cache)
        if recent_failure_result is not None:
            return recent_failure_result
        try:
            report = await scrape_lake_readings(source_url)
            snapshot = _normalize_snapshot(report, source_url)
            _save_cache(snapshot)
            _persist_snapshot_history(snapshot)
            _last_failed_refresh_at = 0.0
            _last_refresh_error = None
            return _with_status(snapshot, "live")
        except Exception as error:
            logger.warning("Official BMC reservoir refresh failed error_type=%s", type(error).__name__)
            try:
                if not fallback_url:
                    raise ValueError("No fallback report source is configured")
                report = await scrape_lake_readings_fallback(fallback_url)
                snapshot = _normalize_snapshot(report, fallback_url)
                _save_cache(snapshot)
                _persist_snapshot_history(snapshot)
                return _with_status(snapshot, "live")
            except Exception as fallback_error:
                logger.warning("BMC fallback reservoir refresh failed error_type=%s", type(fallback_error).__name__)
                message = "Live reservoir data is unavailable; serving the last valid snapshot when available."
                _last_failed_refresh_at = time.monotonic()
                _last_refresh_error = message
            if _is_valid_snapshot(cache):
                return _with_status(cache, "cached", message)
            return _with_status({"readings": []}, "unavailable", message)


async def refresh_reservoir_snapshot() -> dict[str, Any]:
    return await get_latest_reservoir_snapshot()
