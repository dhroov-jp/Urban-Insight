"""Quota-bounded, traffic-aware travel routing and prediction endpoints."""

from __future__ import annotations

import hashlib
import asyncio
import logging
import math
import re
import time
from datetime import date, datetime, time as datetime_time, timedelta, timezone
from typing import Any, Literal
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

from ..config import settings
from ..security import enforce_rate_limit
from ..services.http_client import get_http_client

router = APIRouter(prefix="/api/travel", tags=["travel"])
_ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes"
_TOMTOM_GEOCODE_URL = "https://api.tomtom.com/search/2/geocode/{query}.json"
_TOMTOM_ROUTE_URL = "https://api.tomtom.com/routing/1/calculateRoute/{points}/json"
_IST = ZoneInfo("Asia/Kolkata")
_STRATEGIC_HOURS = (6, 8, 10, 12, 14, 16, 18, 20)
_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_GEOCODE_CACHE: dict[str, tuple[float, float]] = {}
_IN_FLIGHT: dict[str, Any] = {}
_QUOTA_EXHAUSTED_UNTIL = 0.0
_GOOGLE_PERMISSION_DENIED_UNTIL = 0.0
logger = logging.getLogger(__name__)

TravelMode = Literal["car", "taxi", "walking", "bicycle", "transit", "train"]


class RouteRequest(BaseModel):
    origin: str = Field(min_length=1, max_length=300)
    destination: str = Field(min_length=1, max_length=300)
    travel_mode: TravelMode = "car"
    departure_time: datetime

    @field_validator("origin", "destination")
    @classmethod
    def location_must_not_be_blank(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("Location must not be blank")
        return normalized


class PredictionRequest(BaseModel):
    origin: str = Field(min_length=1, max_length=300)
    destination: str = Field(min_length=1, max_length=300)
    start_date: date
    end_date: date
    travel_mode: TravelMode = "car"

    @field_validator("origin", "destination")
    @classmethod
    def location_must_not_be_blank(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("Location must not be blank")
        return normalized

    @field_validator("end_date")
    @classmethod
    def end_date_not_before_start(cls, value: date, info: Any) -> date:
        start_date = info.data.get("start_date")
        if start_date and value < start_date:
            raise ValueError("end_date must not be before start_date")
        if start_date and (value - start_date).days > 31:
            raise ValueError("Travel date range cannot exceed 31 days")
        return value


def _provider_mode(mode: TravelMode) -> str:
    return "TRANSIT" if mode in ("transit", "train") else {
        "car": "DRIVE",
        "taxi": "DRIVE",
        "walking": "WALK",
        "bicycle": "BICYCLE",
    }[mode]


def _seconds(value: str | None) -> int:
    match = re.fullmatch(r"(\d+(?:\.\d+)?)s", value or "")
    if not match:
        raise ValueError("Google Routes returned an invalid duration")
    seconds = round(float(match.group(1)))
    if seconds <= 0:
        raise ValueError("Google Routes returned a non-positive duration")
    return seconds


def _traffic_classification(delay_seconds: int) -> str:
    delay_minutes = delay_seconds / 60
    if delay_minutes <= 10:
        return "LOW"
    if delay_minutes <= 20:
        return "MODERATE"
    if delay_minutes <= 30:
        return "HIGH"
    return "SEVERE"


def _normalised_mode(mode: TravelMode) -> str:
    # Taxi ETA is the same road-routing request as car; fare/availability is separate.
    return "car" if mode == "taxi" else mode


def _cache_key(request: RouteRequest) -> str:
    departure = request.departure_time
    if departure.tzinfo is None:
        departure = departure.replace(tzinfo=_IST)
    return "|".join((
        request.origin.strip().lower(),
        request.destination.strip().lower(),
        request.travel_mode,
        departure.astimezone(_IST).isoformat(),
    ))


def _equivalent_car_cache_key(request: RouteRequest) -> str | None:
    if request.travel_mode not in ("car", "taxi"):
        return None
    equivalent_mode: TravelMode = "taxi" if request.travel_mode == "car" else "car"
    return _cache_key(request.model_copy(update={"travel_mode": equivalent_mode}))


def _cached_route(request: RouteRequest) -> tuple[float, dict[str, Any]] | None:
    cached = _CACHE.get(_cache_key(request))
    if cached is None:
        equivalent_key = _equivalent_car_cache_key(request)
        if equivalent_key:
            cached = _CACHE.get(equivalent_key)
    if cached and time.monotonic() - cached[0] < settings.TRAVEL_CACHE_TTL_SECONDS:
        return cached
    return None


def _in_flight_key(request: RouteRequest) -> str:
    return _cache_key(request.model_copy(update={"travel_mode": "car"})) if request.travel_mode == "taxi" else _cache_key(request)


def _quota_error() -> HTTPException:
    return HTTPException(
        status_code=429,
        detail={
            "code": "ROUTES_QUOTA_EXCEEDED",
            "message": "Google Routes API daily quota has been reached.",
        },
    )


def _provider_unavailable(message: str = "Unable to calculate current traffic conditions.") -> HTTPException:
    return HTTPException(
        status_code=502,
        detail={
            "code": "ROUTES_UNAVAILABLE",
            "message": f"LIVE ROUTING DATA UNAVAILABLE: {message}",
        },
    )


def _demo_route(request: RouteRequest) -> dict[str, Any]:
    """Deterministic UI data that is never used while TRAVEL_DATA_MODE=live."""
    seed = int(hashlib.sha256(_cache_key(request).encode()).hexdigest()[:8], 16)
    static_seconds = 1800 + seed % 3600
    delay_seconds = seed % 1800
    requested_departure = request.departure_time.replace(tzinfo=request.departure_time.tzinfo or _IST).astimezone(_IST)
    now = datetime.now(_IST)
    duration_seconds = static_seconds + delay_seconds
    return {
        "departureTime": requested_departure.isoformat(),
        "durationWithTrafficSeconds": duration_seconds,
        "staticDurationSeconds": static_seconds,
        "distanceMeters": 10000 + seed % 50000,
        "trafficDelaySeconds": delay_seconds,
        "trafficClassification": _traffic_classification(delay_seconds),
        "route": {},
        "travelMode": request.travel_mode,
        "sourceState": "DEMO DATA — NOT LIVE TRAFFIC",
        "provider": "Local demo data",
        "updatedAt": now.isoformat(),
    }


def _tomtom_mode(mode: TravelMode) -> str:
    return {
        "car": "car",
        "taxi": "taxi",
        "transit": "bus",
        "train": "bus",
        "walking": "pedestrian",
        "bicycle": "bicycle",
    }[mode]


async def _geocode_tomtom(client: httpx.AsyncClient, query: str) -> tuple[float, float]:
    normalized = query.strip().lower()
    cached = _GEOCODE_CACHE.get(normalized)
    if cached is not None:
        return cached

    url = _TOMTOM_GEOCODE_URL.format(query=quote(query.strip(), safe=""))
    for params in (
        {"key": settings.TOMTOM_API_KEY, "limit": 1, "countrySet": "IN"},
        {"key": settings.TOMTOM_API_KEY, "limit": 1},
    ):
        response = await client.get(url, params=params, timeout=15.0)
        response.raise_for_status()
        results = response.json().get("results") or []
        if results and isinstance(results[0], dict):
            pos = results[0].get("position") or {}
            lat, lon = pos.get("lat"), pos.get("lon")
            if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
                coords = (float(lat), float(lon))
                if len(_GEOCODE_CACHE) >= 256:
                    _GEOCODE_CACHE.clear()
                _GEOCODE_CACHE[normalized] = coords
                return coords

    raise HTTPException(status_code=422, detail=f"Could not find location '{query.strip()}'. Try a more specific place name.")


async def _request_tomtom_route(request: RouteRequest) -> dict[str, Any]:
    departure = request.departure_time
    if departure.tzinfo is None:
        departure = departure.replace(tzinfo=_IST)
    requested_departure = departure.astimezone(_IST)
    tomtom_mode = _tomtom_mode(request.travel_mode)
    uses_traffic = tomtom_mode in ("car", "taxi", "bus")

    try:
        async with get_http_client(timeout=30.0) as client:
            origin_lat, origin_lon = await _geocode_tomtom(client, request.origin)
            dest_lat, dest_lon = await _geocode_tomtom(client, request.destination)
            points = f"{origin_lat},{origin_lon}:{dest_lat},{dest_lon}"
            params: dict[str, str] = {
                "key": settings.TOMTOM_API_KEY,
                "travelMode": tomtom_mode,
                "traffic": "true" if uses_traffic else "false",
                "departAt": requested_departure.isoformat(),
            }
            if uses_traffic:
                params["computeTravelTimeFor"] = "all"
            response = await client.get(_TOMTOM_ROUTE_URL.format(points=points), params=params, timeout=30.0)
            response.raise_for_status()
            payload = response.json()
    except HTTPException:
        raise
    except httpx.HTTPStatusError as exc:
        logger.warning("TomTom Routing API error status=%s", exc.response.status_code)
        if exc.response.status_code == 429:
            raise _quota_error() from exc
        raise _provider_unavailable() from exc
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("TomTom Routing request failed error_type=%s", type(exc).__name__)
        raise _provider_unavailable() from exc

    routes = payload.get("routes") if isinstance(payload, dict) else None
    if not isinstance(routes, list) or not routes or not isinstance(routes[0], dict):
        raise _provider_unavailable("No route found between the selected locations.")
    route = routes[0]
    summary = route.get("summary") or {}
    duration_seconds = summary.get("travelTimeInSeconds")
    distance_meters = summary.get("lengthInMeters")
    if (
        not isinstance(duration_seconds, (int, float))
        or duration_seconds <= 0
        or not isinstance(distance_meters, (int, float))
        or distance_meters <= 0
    ):
        raise _provider_unavailable("The routing provider returned incomplete route metrics.")

    static_raw = summary.get("noTrafficTravelTimeInSeconds")
    static_seconds = int(static_raw) if isinstance(static_raw, (int, float)) and static_raw > 0 else int(duration_seconds)
    duration_seconds_int = int(round(duration_seconds))
    delay_seconds = max(0, duration_seconds_int - static_seconds) if uses_traffic else 0

    now = datetime.now(_IST)
    is_live = abs((requested_departure - now).total_seconds()) <= 15 * 60
    if is_live and uses_traffic:
        source_state = "LIVE TRAFFIC"
    elif tomtom_mode in ("car", "taxi"):
        source_state = "TRAFFIC-AWARE PREDICTION"
    elif tomtom_mode == "bus":
        source_state = "TRANSIT TRAFFIC PREDICTION"
    else:
        source_state = "ESTIMATED TRAVEL TIME"

    return {
        "departureTime": requested_departure.isoformat(),
        "durationWithTrafficSeconds": duration_seconds_int,
        "staticDurationSeconds": static_seconds,
        "distanceMeters": int(round(distance_meters)),
        "trafficDelaySeconds": delay_seconds,
        "trafficClassification": _traffic_classification(delay_seconds),
        "route": {},
        "travelMode": request.travel_mode,
        "sourceState": source_state,
        "provider": "TomTom Routing",
        "updatedAt": now.isoformat(),
    }


async def _request_route(request: RouteRequest) -> dict[str, Any]:
    global _QUOTA_EXHAUSTED_UNTIL, _GOOGLE_PERMISSION_DENIED_UNTIL
    if settings.TRAVEL_DATA_MODE.lower() == "demo":
        return _demo_route(request)
    if not settings.GOOGLE_MAPS_API_KEY and not settings.TOMTOM_API_KEY:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ROUTES_UNAVAILABLE",
                "message": "LIVE ROUTING DATA UNAVAILABLE: GOOGLE_MAPS_API_KEY is not configured.",
            },
        )
    if time.monotonic() < _QUOTA_EXHAUSTED_UNTIL:
        raise _quota_error()
    if (not settings.GOOGLE_MAPS_API_KEY or time.monotonic() < _GOOGLE_PERMISSION_DENIED_UNTIL) and settings.TOMTOM_API_KEY:
        return await _request_tomtom_route(request)

    departure = request.departure_time
    if departure.tzinfo is None:
        departure = departure.replace(tzinfo=_IST)
    mode = _provider_mode(request.travel_mode)
    body: dict[str, Any] = {
        "origin": {"address": request.origin.strip()},
        "destination": {"address": request.destination.strip()},
        "travelMode": mode,
        "departureTime": departure.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    if mode == "DRIVE":
        body["routingPreference"] = "TRAFFIC_AWARE_OPTIMAL"
        body["trafficModel"] = "BEST_GUESS"
    headers = {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": settings.GOOGLE_MAPS_API_KEY,
        "X-Goog-FieldMask": "routes.duration,routes.staticDuration,routes.distanceMeters,routes.polyline.encodedPolyline",
    }
    logger.info(
        "Travel route provider request mode=%s",
        request.travel_mode,
    )
    try:
        async with get_http_client(timeout=30.0) as client:
            response = await client.post(_ROUTES_URL, json=body, headers=headers, timeout=30.0)
            logger.info("Google Routes API response status=%s", response.status_code)
            response.raise_for_status()
            payload = response.json()
    except httpx.HTTPStatusError as exc:
        provider_text = exc.response.text[:500].lower()
        logger.warning("Google Routes API error status=%s", exc.response.status_code)
        if exc.response.status_code in (401, 403):
            _GOOGLE_PERMISSION_DENIED_UNTIL = time.monotonic() + 300
            if settings.TOMTOM_API_KEY:
                return await _request_tomtom_route(request)
        if (
            exc.response.status_code == 429
            or "over_query_limit" in provider_text
            or "resource_exhausted" in provider_text
            or "quota exceeded" in provider_text
            or "daily quota" in provider_text
        ):
            _QUOTA_EXHAUSTED_UNTIL = time.monotonic() + 300
            raise _quota_error() from exc
        raise _provider_unavailable() from exc
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("Google Routes request failed error_type=%s", type(exc).__name__)
        raise _provider_unavailable() from exc

    if not isinstance(payload, dict):
        raise _provider_unavailable("The routing provider returned an invalid response.")
    routes = payload.get("routes")
    if not isinstance(routes, list) or not routes:
        raise _provider_unavailable("The routing provider returned no route.")
    route = routes[0]
    if not isinstance(route, dict):
        raise _provider_unavailable("The routing provider returned an invalid route.")
    try:
        duration_seconds = _seconds(route.get("duration"))
        static_seconds = _seconds(route.get("staticDuration") or route.get("duration"))
    except (AttributeError, TypeError, ValueError) as exc:
        raise _provider_unavailable("The routing provider returned invalid duration values.") from exc
    distance_meters = route.get("distanceMeters")
    polyline = route.get("polyline")
    encoded_polyline = polyline.get("encodedPolyline") if isinstance(polyline, dict) else None
    if (
        isinstance(distance_meters, bool)
        or not isinstance(distance_meters, (int, float))
        or not math.isfinite(distance_meters)
        or distance_meters <= 0
        or not isinstance(encoded_polyline, str)
        or not encoded_polyline
    ):
        raise _provider_unavailable("The routing provider returned an incomplete route.")
    delay_seconds = duration_seconds - static_seconds if mode == "DRIVE" else 0
    requested_departure = departure.astimezone(_IST)
    now = datetime.now(_IST)
    is_live = abs((requested_departure - now).total_seconds()) <= 15 * 60
    source_state = "LIVE TRAFFIC" if is_live else (
        "TRAFFIC-AWARE PREDICTION" if mode == "DRIVE" else "SCHEDULE-BASED ROUTING"
    )
    return {
        "departureTime": requested_departure.isoformat(),
        "durationWithTrafficSeconds": duration_seconds,
        "staticDurationSeconds": static_seconds,
        "distanceMeters": distance_meters,
        "trafficDelaySeconds": delay_seconds,
        "trafficClassification": _traffic_classification(delay_seconds),
        "route": {"encodedPolyline": encoded_polyline},
        "travelMode": request.travel_mode,
        "sourceState": source_state,
        "provider": "Google Routes",
        "updatedAt": now.isoformat(),
    }


async def calculate_route(request: RouteRequest) -> dict[str, Any]:
    key = _cache_key(request)
    cached = _cached_route(request)
    if cached:
        logger.info("Travel route cache hit")
        result = dict(cached[1])
        result["travelMode"] = request.travel_mode
        result["cached"] = True
        _CACHE[key] = cached
        return result
    in_flight_key = _in_flight_key(request)
    if in_flight_key in _IN_FLIGHT:
        logger.info("Travel route request deduplicated")
        result = dict(await _IN_FLIGHT[in_flight_key])
        result["travelMode"] = request.travel_mode
        _CACHE[key] = (time.monotonic(), result)
        return result

    logger.info("Travel route cache miss")
    task = asyncio.create_task(_request_route(request))
    _IN_FLIGHT[in_flight_key] = task
    try:
        result = await task
        _CACHE[key] = (time.monotonic(), result)
        return result
    finally:
        _IN_FLIGHT.pop(in_flight_key, None)


def _route_request_for(request: PredictionRequest, day: date, hour: int, minute: int = 0) -> RouteRequest:
    return RouteRequest(
        origin=request.origin,
        destination=request.destination,
        travel_mode=request.travel_mode,
        departure_time=datetime.combine(day, datetime_time(hour=hour, minute=minute), tzinfo=_IST),
    )


async def _evaluate(
    requests: list[RouteRequest],
    budget: int,
    count: int,
) -> tuple[list[dict[str, Any]], int]:
    results: list[dict[str, Any]] = []
    for route_request in requests:
        if count >= budget:
            logger.warning("Travel prediction request limit reached count=%s budget=%s", count, budget)
            break
        key = _cache_key(route_request)
        cache_valid = _cached_route(route_request) is not None
        result = await calculate_route(route_request)
        results.append(result)
        if not cache_valid:
            count += 1
        logger.info("Travel prediction request count=%s budget=%s", count, budget)
    return results, count


@router.post("/route")
async def route(payload: RouteRequest, request: Request) -> dict[str, Any]:
    enforce_rate_limit(request, "travel", settings.RATE_LIMIT_TRAVEL_PER_MINUTE, 60)
    return await calculate_route(payload)


@router.post("/predict")
async def predict(payload: PredictionRequest, request: Request) -> dict[str, Any]:
    enforce_rate_limit(request, "travel", settings.RATE_LIMIT_TRAVEL_PER_MINUTE, 60)
    prediction = payload
    now = datetime.now(_IST)
    budget = max(1, settings.MAX_ROUTE_REQUESTS_PER_SEARCH)
    strategic_requests: list[RouteRequest] = []
    current = prediction.start_date
    while current <= prediction.end_date:
        for hour in _STRATEGIC_HOURS:
            departure = datetime.combine(current, datetime_time(hour=hour), tzinfo=_IST)
            if departure > now:
                strategic_requests.append(_route_request_for(prediction, current, hour))
        current += timedelta(days=1)
    if not strategic_requests:
        raise HTTPException(status_code=422, detail="The selected date range contains no future departure slots.")

    results, request_count = await _evaluate(strategic_requests, budget, 0)
    if not results:
        raise HTTPException(status_code=422, detail="The selected date range contains no future departure slots.")

    best = min(results, key=lambda item: (
        item["durationWithTrafficSeconds"], item["trafficDelaySeconds"], item["departureTime"],
    ))
    best_departure = datetime.fromisoformat(best["departureTime"])
    refinement_requests = [
        _route_request_for(prediction, best_departure.date(), hour, minute)
        for offset in (-2, -1, 0, 1, 2)
        for hour, minute in [(
            (best_departure.hour * 60 + best_departure.minute + offset * 30) // 60,
            (best_departure.hour * 60 + best_departure.minute + offset * 30) % 60,
        )]
        if datetime.combine(best_departure.date(), datetime_time(hour=hour, minute=minute), tzinfo=_IST) > now
    ]
    refinement_results, request_count = await _evaluate(refinement_requests, budget, request_count)
    all_results = results + refinement_results
    best = min(all_results, key=lambda item: (
        item["durationWithTrafficSeconds"], item["trafficDelaySeconds"], item["departureTime"],
    ))
    best_date = best["departureTime"][:10]
    same_day = sorted(
        (item for item in all_results if item["departureTime"][:10] == best_date and item is not best),
        key=lambda item: (item["durationWithTrafficSeconds"], item["trafficDelaySeconds"]),
    )
    date_results: dict[str, list[dict[str, Any]]] = {}
    for item in all_results:
        date_results.setdefault(item["departureTime"][:10], []).append(item)
    return {
        "best": best,
        "alternatives": same_day[:4],
        "evaluatedDates": [
            {"date": day, "bestDurationSeconds": min(item["durationWithTrafficSeconds"] for item in items)}
            for day, items in sorted(date_results.items())
        ],
        "evaluatedDepartureCount": len(all_results),
        "requestCount": request_count,
        "requestLimit": budget,
        "dataSource": "DEMO DATA — NOT LIVE TRAFFIC" if settings.TRAVEL_DATA_MODE.lower() == "demo" else f"{best.get('provider', 'Google Routes')} · Traffic-aware prediction",
        "updatedAt": datetime.now(_IST).isoformat(),
    }
