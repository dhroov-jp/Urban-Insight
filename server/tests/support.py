"""Reusable deterministic fixtures for backend tests; no production data or secrets."""

from datetime import datetime, timezone

from server.app.services.reservoir_service import RESERVOIR_NAMES


VALID_COORDINATES = {"latitude": 19.076, "longitude": 72.8777}
INVALID_COORDINATES = {"latitude": 91, "longitude": 181}
VALID_POLYGON = {
    "type": "Polygon",
    "coordinates": [[
        [72.82, 19.05],
        [72.83, 19.05],
        [72.83, 19.06],
        [72.82, 19.06],
        [72.82, 19.05],
    ]],
}
INVALID_GEOJSON = {
    "type": "Polygon",
    "coordinates": [[
        [72.82, 19.05],
        [72.83, 19.06],
        [72.82, 19.06],
        [72.83, 19.05],
        [72.82, 19.05],
    ]],
}


def valid_urbanpulse_report_payload() -> dict:
    return {
        "title": "Blocked crossing",
        "category": "road_damage",
        "description": "A damaged crossing needs attention from the city.",
        **VALID_COORDINATES,
    }


def sample_reservoir_snapshot(fetched_at: datetime | None = None) -> dict:
    fetched_at = fetched_at or datetime.now(timezone.utc)
    last_updated = "2026-12-01T06:00:00+05:30"
    readings = [
        {
            "reservoirName": name,
            "storageML": 1000,
            "capacityML": 2000,
            "percentage": 50,
            "lastUpdated": last_updated,
        }
        for name in sorted(RESERVOIR_NAMES)
    ]
    return {
        "source": "BMC",
        "sourceUrl": "https://example.test/report",
        "lastUpdated": last_updated,
        "fetchedAt": fetched_at.isoformat(),
        "readings": readings,
    }


TOMTOM_SUCCESS_RESPONSE = {
    "flowSegmentData": {
        "currentSpeed": 30,
        "freeFlowSpeed": 60,
        "description": "Sample Test Road",
        "dateTime": "2026-12-02T12:00:00Z",
    }
}

WAQI_SUCCESS_RESPONSE = {
    "status": "ok",
    "data": {
        "aqi": 42,
        "city": {"name": "Sample Monitoring Station", "geo": [19.08, 72.88]},
        "time": {"iso": "2026-12-02T12:00:00+05:30"},
    },
}

GOOGLE_ROUTES_SUCCESS_RESPONSE = {
    "routes": [{
        "duration": "1800s",
        "staticDuration": "1500s",
        "distanceMeters": 12000,
        "polyline": {"encodedPolyline": "sample-polyline"},
    }]
}
