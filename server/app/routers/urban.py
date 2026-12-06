import math
import logging
import sqlite3
from datetime import datetime, timezone
from typing import Any, Optional
from fastapi import APIRouter, HTTPException, Query, Request
import httpx
from ..config import settings
from ..db import get_nearest_zone
from ..security import enforce_rate_limit
from ..services.http_client import get_http_client

router = APIRouter(prefix="/urban", tags=["urban"])
logger = logging.getLogger(__name__)


def _data_provenance(source: str, is_mock: bool, observed_at: str | None = None) -> dict[str, Any]:
    return {
        "source": source,
        "is_mock": is_mock,
        "observed_at": observed_at,
        "fetched_at": datetime.now(timezone.utc).isoformat(),
    }

def haversine(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    R = 6371.0  # Earth's radius in km
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat / 2)**2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlon / 2)**2
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return R * c

@router.get("/traffic")
async def get_traffic(
    request: Request,
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
):
    enforce_rate_limit(request, "provider_lookup", settings.RATE_LIMIT_PROVIDER_PER_MINUTE, 60)
    return await fetch_traffic_observation(lat, lng)


async def fetch_traffic_observation(lat: float, lng: float) -> dict[str, Any]:
    source = "TomTom Traffic Flow API"
    if not settings.TOMTOM_API_KEY:
        provenance = _data_provenance("Deterministic demo data", True)
        h = abs(hash(f"{lat:.4f},{lng:.4f}"))
        mock_congestion = float(h % 85)  # Max 85% congestion
        mock_speed = float(20 + (h % 50))
        mock_free_flow = float(80)
        
        # Check if user clicked in open water (using raw coordinates mapping)
        # Approximate bounds for Mumbai bay/sea areas
        if lng < 72.805 or (lat < 18.96 and lng < 72.825):
            return {
                "status": "no_segment_found",
                "message": "No road segment found (clicked in open water/sea).",
                **provenance,
            }
            
        return {
            "status": "ok",
            "congestion_percentage": mock_congestion,
            "current_speed": mock_speed,
            "free_flow_speed": mock_free_flow,
            "road_name": f"Mumbai Road Segment {(h % 300) + 1}",
            "message": "TomTom credentials are not configured; returning deterministic demo data.",
            **provenance,
        }

    url = f"https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json?point={lat},{lng}&key={settings.TOMTOM_API_KEY}"
    try:
        async with get_http_client(timeout=5.0) as client:
            r = await client.get(url, timeout=5.0)
            if r.status_code != 200:
                return {
                    "status": "error",
                    "message": f"TomTom API error (status code {r.status_code})",
                    **_data_provenance(source, False),
                }
            
            data = r.json()
            if "flowSegmentData" not in data:
                return {
                    "status": "no_segment_found",
                    "message": "No road segment found near coordinates.",
                    **_data_provenance(source, False),
                }
            
            flow = data["flowSegmentData"]
            current_speed = flow.get("currentSpeed")
            free_flow_speed = flow.get("freeFlowSpeed")
            if (
                not isinstance(current_speed, (int, float))
                or not isinstance(free_flow_speed, (int, float))
                or not math.isfinite(current_speed)
                or not math.isfinite(free_flow_speed)
                or current_speed < 0
                or free_flow_speed <= 0
            ):
                return {
                    "status": "error",
                    "message": "TomTom response did not contain valid speed measurements.",
                    **_data_provenance(source, False),
                }
            
            congestion = (1 - (current_speed / free_flow_speed)) * 100
            congestion = max(0.0, min(100.0, congestion))
            
            road_name = flow.get("description", "Unnamed Road segment")
            current_flow = flow.get("currentFlow") or {}
            observed_at = (
                flow.get("dateTime")
                or flow.get("timestamp")
                or (current_flow.get("dateTime") if isinstance(current_flow, dict) else None)
            )
            return {
                "status": "ok",
                "congestion_percentage": round(congestion, 1),
                "current_speed": current_speed,
                "free_flow_speed": free_flow_speed,
                "road_name": road_name,
                **_data_provenance(source, False, observed_at),
            }
    except (httpx.HTTPError, ValueError) as e:
        logger.warning("TomTom traffic request failed error_type=%s", type(e).__name__)
        return {
            "status": "error",
            "message": "TomTom traffic provider request failed.",
            **_data_provenance(source, False),
        }

@router.get("/aqi")
async def get_aqi(
    request: Request,
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
):
    enforce_rate_limit(request, "provider_lookup", settings.RATE_LIMIT_PROVIDER_PER_MINUTE, 60)
    return await fetch_aqi_observation(lat, lng)


async def fetch_aqi_observation(lat: float, lng: float) -> dict[str, Any]:
    source = "World Air Quality Index (WAQI)"
    if not settings.WAQI_API_KEY:
        provenance = _data_provenance("Deterministic demo data", True)
        h = abs(hash(f"{lat:.4f},{lng:.4f}"))
        mock_aqi = int(45 + (h % 230))  # AQI between 45 and 275
        station_names = ["Bandra East", "Dharavi Sector 3", "Colaba Coastal", "Kurla West", "Sion Circle", "Andheri West link"]
        mock_station = station_names[h % len(station_names)]
        
        # Clicked in open sea: make station distance larger
        if lng < 72.805 or (lat < 18.96 and lng < 72.825):
            mock_distance = round(float(12.5 + (h % 80) / 10.0), 1)  # 12.5 to 20.5 km
        else:
            mock_distance = round(float(0.5 + (h % 45) / 10.0), 1)   # 0.5 to 5.0 km
            
        return {
            "status": "ok",
            "aqi": mock_aqi,
            "station_name": f"{mock_station} Air Quality Station",
            "distance_km": mock_distance,
            "message": "WAQI credentials are not configured; returning deterministic demo data.",
            **provenance,
        }

    url = f"https://api.waqi.info/feed/geo:{lat};{lng}/?token={settings.WAQI_API_KEY}"
    try:
        async with get_http_client(timeout=5.0) as client:
            r = await client.get(url, timeout=5.0)
            if r.status_code != 200:
                return {
                    "status": "error",
                    "message": f"WAQI API returned status code {r.status_code}",
                    **_data_provenance(source, False),
                }
            
            data = r.json()
            if data.get("status") != "ok" or "data" not in data:
                return {
                    "status": "error",
                    "message": "WAQI did not return a valid air-quality observation.",
                    **_data_provenance(source, False),
                }
            
            aqi_data = data["data"]
            aqi = aqi_data.get("aqi")
            
            try:
                aqi = int(aqi)
            except (ValueError, TypeError):
                return {
                    "status": "error",
                    "message": "WAQI response did not contain a valid AQI measurement.",
                    **_data_provenance(source, False),
                }
                
            city = aqi_data.get("city", {})
            station_name = city.get("name", "Unknown Station")
            observation_time = aqi_data.get("time", {})
            observed_at = observation_time.get("iso") if isinstance(observation_time, dict) else None
            
            # Calculate distance to station coordinates
            geo = city.get("geo", [])
            distance = 0.0
            if len(geo) >= 2:
                try:
                    stat_lat, stat_lng = float(geo[0]), float(geo[1])
                    distance = round(haversine(lat, lng, stat_lat, stat_lng), 1)
                except ValueError:
                    pass
            
            return {
                "status": "ok",
                "aqi": aqi,
                "station_name": station_name,
                "distance_km": distance,
                **_data_provenance(source, False, observed_at),
            }
    except (httpx.HTTPError, ValueError) as e:
        logger.warning("WAQI request failed error_type=%s", type(e).__name__)
        return {
            "status": "error",
            "message": "WAQI provider request failed.",
            **_data_provenance(source, False),
        }

@router.get("/static-layers")
async def get_static_layers(
    request: Request,
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
):
    enforce_rate_limit(request, "provider_lookup", settings.RATE_LIMIT_PROVIDER_PER_MINUTE, 60)
    try:
        zone = get_nearest_zone(lat, lng)
        if not zone:
            return {
                "status": "error",
                "message": "No zone mapping available in database."
            }
        return {
            "status": "ok",
            "zone_name": zone["zone_name"],
            "population_density_2020": zone["population_density"],
            "annual_crime_rate_2025": zone["crime_rate"]
        }
    except sqlite3.Error as e:
        logger.error("Static urban layer lookup failed error_type=%s", type(e).__name__)
        return {
            "status": "error",
            "message": "Urban reference data is temporarily unavailable."
        }
