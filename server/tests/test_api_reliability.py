import asyncio
import json
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
import httpx
from pydantic import ValidationError
from starlette.requests import Request

from server.app.config import Settings, settings
from server.app import db
from server.app.routers import community, reservoirs, travel
from server.app.services import reservoir_service
from support import GOOGLE_ROUTES_SUCCESS_RESPONSE, sample_reservoir_snapshot


def _request():
    return Request({
        "type": "http",
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 5000),
        "root_path": "",
        "path": "/api/reservoirs/scrape",
        "raw_path": b"/api/reservoirs/scrape",
        "query_string": b"",
        "headers": [(b"host", b"testserver")],
    })


class APIConfigurationTests(unittest.TestCase):
    def test_cors_origins_must_be_explicit(self):
        configured = Settings(CORS_ORIGINS=["https://urban.example.test"])
        self.assertEqual(configured.CORS_ORIGINS, ["https://urban.example.test"])
        with self.assertRaises(ValueError):
            Settings(CORS_ORIGINS=["*"])

    def test_public_reservoir_source_url_removes_credentials(self):
        source = reservoir_service._safe_source_url(
            "https://user:password@example.test/report?token=private&guest_user=english"
        )
        self.assertEqual(source, "https://example.test/report?guest_user=english")

    def test_missing_required_report_and_route_fields_are_rejected(self):
        with self.assertRaises(ValidationError):
            community.ReportCreate(category="road_damage", description="long enough report", latitude=19, longitude=72)
        with self.assertRaises(ValidationError):
            travel.RouteRequest(origin="Origin", travel_mode="car", departure_time=datetime.now(timezone.utc))

    def test_invalid_travel_date_range_is_rejected(self):
        with self.assertRaises(ValidationError):
            travel.PredictionRequest(
                origin="Origin",
                destination="Destination",
                start_date="2026-12-10",
                end_date="2026-12-09",
            )


class ReservoirHistoryTests(unittest.IsolatedAsyncioTestCase):
    async def test_history_excludes_seeded_rows_but_returns_provider_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            database_path = Path(directory) / "urbaninsight.sqlite3"
            today = datetime.now().date().isoformat()
            with patch.object(settings, "DATABASE_PATH", str(database_path)):
                with db._cursor():
                    pass
                db.save_scraped_readings(
                    [{
                        "lake_name": "Bhatsa",
                        "percent_stock": 50,
                        "content_ml": 358518.5,
                        "rainfall_mm_24hr": 0,
                    }],
                    today,
                    "https://example.test/reservoir-report",
                )

                lake_history = await reservoirs.get_reservoir_history(lake="Bhatsa", days=365)
                city_history = await reservoirs.get_reservoir_history(lake=None, days=365)

            self.assertEqual([reading.date for reading in lake_history], [today])
            self.assertEqual([reading.date for reading in city_history], [today])


class ReservoirRefreshTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        reservoir_service._last_failed_refresh_at = 0.0
        reservoir_service._last_refresh_error = None

    async def test_manual_refresh_obeys_cooldown(self):
        reservoirs._last_manual_refresh_at = 0
        with (
            patch.object(settings, "RESERVOIR_MANUAL_REFRESH_COOLDOWN_SECONDS", 60),
            patch.object(
                reservoirs,
                "refresh_reservoir_snapshot",
                AsyncMock(return_value={"sourceStatus": "cached", "readings": []}),
            ),
        ):
            result = await reservoirs.trigger_manual_scrape(_request())
            self.assertEqual(result["status"], "cached")
            with self.assertRaises(HTTPException) as raised:
                await reservoirs.trigger_manual_scrape(_request())
        self.assertEqual(raised.exception.status_code, 429)

    async def test_recent_valid_snapshot_skips_provider_scrape(self):
        with tempfile.TemporaryDirectory() as directory:
            cache_path = Path(directory) / "reservoir_latest.json"
            cache_path.write_text(
                json.dumps(sample_reservoir_snapshot(datetime.now(timezone.utc))),
                encoding="utf-8",
            )
            scraper = AsyncMock()
            with (
                patch.object(settings, "DATABASE_PATH", str(Path(directory) / "concurrent.sqlite")),
                patch.object(reservoir_service, "CACHE_PATH", cache_path),
                patch.object(settings, "RESERVOIR_SCRAPER_URL", "https://example.test/report"),
                patch.object(settings, "RESERVOIR_FALLBACK_URL", ""),
                patch.object(reservoir_service, "scrape_lake_readings", scraper),
            ):
                result = await reservoir_service.get_latest_reservoir_snapshot()
            self.assertEqual(result["sourceStatus"], "cached")
            scraper.assert_not_awaited()

    async def test_concurrent_stale_snapshot_requests_share_one_scrape(self):
        with tempfile.TemporaryDirectory() as directory:
            cache_path = Path(directory) / "reservoir_latest.json"
            cache_path.write_text(
                json.dumps(sample_reservoir_snapshot(datetime.now(timezone.utc) - timedelta(days=1))),
                encoding="utf-8",
            )
            report = {
                "lastUpdated": "2026-12-02",
                "readings": [
                    {
                        "reservoirName": name,
                        "storageML": 1000,
                        "capacityML": 2000,
                        "percentage": 50,
                    }
                    for name in reservoir_service.RESERVOIR_NAMES
                ],
            }
            async def scrape(_url):
                await asyncio.sleep(0.02)
                return report

            scraper = AsyncMock(side_effect=scrape)
            with (
                patch.object(settings, "DATABASE_PATH", str(Path(directory) / "concurrent.sqlite")),
                patch.object(reservoir_service, "CACHE_PATH", cache_path),
                patch.object(settings, "RESERVOIR_SCRAPER_URL", "https://example.test/report"),
                patch.object(settings, "RESERVOIR_FALLBACK_URL", ""),
                patch.object(reservoir_service, "scrape_lake_readings", scraper),
            ):
                first, second = await asyncio.gather(
                    reservoir_service.get_latest_reservoir_snapshot(),
                    reservoir_service.get_latest_reservoir_snapshot(),
                )
            self.assertEqual(scraper.await_count, 1)
            self.assertEqual({first["sourceStatus"], second["sourceStatus"]}, {"live", "cached"})

    async def test_failed_scrape_attempt_is_throttled(self):
        with tempfile.TemporaryDirectory() as directory:
            cache_path = Path(directory) / "reservoir_latest.json"
            cache_path.write_text(
                json.dumps(
                    sample_reservoir_snapshot(datetime.now(timezone.utc) - timedelta(days=1)),
                ),
                encoding="utf-8",
            )
            scraper = AsyncMock(side_effect=RuntimeError("provider unavailable"))
            fallback = AsyncMock(side_effect=RuntimeError("fallback unavailable"))
            with (
                patch.object(reservoir_service, "CACHE_PATH", cache_path),
                patch.object(settings, "RESERVOIR_SCRAPER_URL", "https://example.test/report"),
                patch.object(settings, "RESERVOIR_FALLBACK_URL", "https://example.test/fallback"),
                patch.object(settings, "RESERVOIR_REFRESH_INTERVAL_SECONDS", 600),
                patch.object(reservoir_service, "scrape_lake_readings", scraper),
                patch.object(reservoir_service, "scrape_lake_readings_fallback", fallback),
            ):
                first = await reservoir_service.get_latest_reservoir_snapshot()
                second = await reservoir_service.get_latest_reservoir_snapshot()
            self.assertEqual(first["sourceStatus"], "cached")
            self.assertEqual(second["sourceStatus"], "cached")
            self.assertIn("last valid snapshot", first["error"])
            self.assertNotIn("fallback unavailable", first["error"])
            self.assertEqual(scraper.await_count, 1)
            self.assertEqual(fallback.await_count, 1)


class TravelRequestTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        travel._CACHE.clear()
        travel._GEOCODE_CACHE.clear()
        travel._IN_FLIGHT.clear()
        travel._QUOTA_EXHAUSTED_UNTIL = time.monotonic() + 300
        travel._GOOGLE_PERMISSION_DENIED_UNTIL = 0.0

    async def test_quota_error_is_not_cached(self):
        request = travel.RouteRequest(
            origin="Origin",
            destination="Destination",
            travel_mode="car",
            departure_time=datetime.now(timezone.utc),
        )
        with (
            patch.object(settings, "TRAVEL_DATA_MODE", "live"),
            patch.object(settings, "GOOGLE_MAPS_API_KEY", "configured"),
            self.assertRaises(HTTPException) as raised,
        ):
            await travel.calculate_route(request)
        self.assertEqual(raised.exception.status_code, 429)
        self.assertEqual(raised.exception.detail["code"], "ROUTES_QUOTA_EXCEEDED")
        self.assertNotIn(travel._cache_key(request), travel._CACHE)

    async def test_incomplete_provider_route_is_not_cached(self):
        travel._QUOTA_EXHAUSTED_UNTIL = 0.0
        request = travel.RouteRequest(
            origin="Origin",
            destination="Destination",
            travel_mode="car",
            departure_time=datetime.now(timezone.utc),
        )

        class FakeResponse:
            status_code = 200

            def raise_for_status(self):
                return None

            def json(self):
                return {"routes": [{
                    "duration": "30s",
                    "staticDuration": "20s",
                    "distanceMeters": 100,
                }]}

        class FakeClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return None

            async def post(self, *_args, **_kwargs):
                return FakeResponse()

        with (
            patch.object(settings, "TRAVEL_DATA_MODE", "live"),
            patch.object(settings, "GOOGLE_MAPS_API_KEY", "configured"),
            patch.object(travel.httpx, "AsyncClient", return_value=FakeClient()),
            self.assertRaises(HTTPException) as raised,
        ):
            await travel.calculate_route(request)
        self.assertEqual(raised.exception.status_code, 502)
        self.assertIn("incomplete route", raised.exception.detail["message"])
        self.assertNotIn(travel._cache_key(request), travel._CACHE)

    def test_route_cache_key_includes_origin_destination_mode_and_departure(self):
        departure = datetime(2026, 12, 2, 8, tzinfo=timezone.utc)
        base = travel.RouteRequest(
            origin="Origin",
            destination="Destination",
            travel_mode="car",
            departure_time=departure,
        )
        self.assertNotEqual(
            travel._cache_key(base),
            travel._cache_key(base.model_copy(update={"origin": "Other origin"})),
        )
        self.assertNotEqual(
            travel._cache_key(base),
            travel._cache_key(base.model_copy(update={"destination": "Other destination"})),
        )
        self.assertNotEqual(
            travel._cache_key(base),
            travel._cache_key(base.model_copy(update={"travel_mode": "walking"})),
        )
        self.assertNotEqual(
            travel._cache_key(base),
            travel._cache_key(base.model_copy(update={"travel_mode": "taxi"})),
        )
        self.assertNotEqual(
            travel._cache_key(base),
            travel._cache_key(base.model_copy(update={"departure_time": departure + timedelta(hours=1)})),
        )

    async def test_identical_route_requests_share_one_in_flight_provider_call(self):
        request = travel.RouteRequest(
            origin="Origin",
            destination="Destination",
            travel_mode="car",
            departure_time=datetime.now(timezone.utc),
        )

        async def route_result(_request):
            await asyncio.sleep(0.02)
            return {"travelMode": "car", "provider": "Google Routes"}

        provider = AsyncMock(side_effect=route_result)
        with patch.object(travel, "_request_route", provider):
            results = await asyncio.gather(
                travel.calculate_route(request),
                travel.calculate_route(request),
            )
        self.assertEqual(provider.await_count, 1)
        self.assertEqual(results[0]["provider"], results[1]["provider"])

    async def test_taxi_reuses_car_provider_cache_without_collapsing_cache_keys(self):
        car_request = travel.RouteRequest(
            origin="Origin",
            destination="Destination",
            travel_mode="car",
            departure_time=datetime.now(timezone.utc),
        )
        taxi_request = car_request.model_copy(update={"travel_mode": "taxi"})
        travel._CACHE[travel._cache_key(car_request)] = (
            time.monotonic(),
            {"travelMode": "car", "provider": "Google Routes"},
        )

        result = await travel.calculate_route(taxi_request)
        self.assertEqual(result["travelMode"], "taxi")
        self.assertTrue(result["cached"])
        self.assertEqual(result["provider"], "Google Routes")

    async def test_valid_provider_route_is_cached(self):
        travel._QUOTA_EXHAUSTED_UNTIL = 0.0
        request = travel.RouteRequest(
            origin="Origin",
            destination="Destination",
            travel_mode="car",
            departure_time=datetime.now(timezone.utc) + timedelta(minutes=1),
        )

        class FakeResponse:
            status_code = 200
            text = ""

            def raise_for_status(self):
                return None

            def json(self):
                return GOOGLE_ROUTES_SUCCESS_RESPONSE

        class FakeClient:
            def __init__(self):
                self.calls = 0

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return None

            async def post(self, *_args, **_kwargs):
                self.calls += 1
                return FakeResponse()

        client = FakeClient()
        with (
            patch.object(settings, "TRAVEL_DATA_MODE", "live"),
            patch.object(settings, "GOOGLE_MAPS_API_KEY", "test-key-not-a-secret"),
            patch.object(travel.httpx, "AsyncClient", return_value=client),
        ):
            result = await travel.calculate_route(request)
            cached = await travel.calculate_route(request)

        self.assertEqual(client.calls, 1)
        self.assertEqual(result["provider"], "Google Routes")
        self.assertEqual(result["durationWithTrafficSeconds"], 1800)
        self.assertTrue(cached["cached"])

    async def test_quota_error_prevents_repeated_provider_attempts(self):
        travel._QUOTA_EXHAUSTED_UNTIL = 0.0
        request = travel.RouteRequest(
            origin="Origin",
            destination="Destination",
            travel_mode="car",
            departure_time=datetime.now(timezone.utc),
        )

        class FakeResponse:
            status_code = 429
            text = '{"error":{"status":"RESOURCE_EXHAUSTED"}}'
            request = httpx.Request("POST", "https://routes.googleapis.com")

            def raise_for_status(self):
                raise httpx.HTTPStatusError("quota", request=self.request, response=self)

        class FakeClient:
            calls = 0

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return None

            async def post(self, *_args, **_kwargs):
                self.calls += 1
                return FakeResponse()

        client = FakeClient()
        with (
            patch.object(settings, "TRAVEL_DATA_MODE", "live"),
            patch.object(settings, "GOOGLE_MAPS_API_KEY", "test-key-not-a-secret"),
            patch.object(travel.httpx, "AsyncClient", return_value=client),
        ):
            for _ in range(2):
                with self.assertRaises(HTTPException) as raised:
                    await travel.calculate_route(request)
                self.assertEqual(raised.exception.status_code, 429)

        self.assertEqual(client.calls, 1)
        self.assertNotIn(travel._cache_key(request), travel._CACHE)

    async def test_google_permission_denied_falls_back_to_tomtom_routing(self):
        travel._QUOTA_EXHAUSTED_UNTIL = 0.0
        request = travel.RouteRequest(
            origin="Thane",
            destination="Sion",
            travel_mode="transit",
            departure_time=datetime.now(timezone.utc) + timedelta(hours=2),
        )

        class GoogleForbiddenResponse:
            status_code = 403
            text = '{"error":{"status":"PERMISSION_DENIED"}}'
            request = httpx.Request("POST", "https://routes.googleapis.com")

            def raise_for_status(self):
                raise httpx.HTTPStatusError("forbidden", request=self.request, response=self)

        class TomTomJsonResponse:
            status_code = 200

            def __init__(self, payload):
                self._payload = payload

            def raise_for_status(self):
                return None

            def json(self):
                return self._payload

        class FakeFallbackClient:
            def __init__(self):
                self.post_calls = 0
                self.get_calls = 0

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return None

            async def post(self, *_args, **_kwargs):
                self.post_calls += 1
                return GoogleForbiddenResponse()

            async def get(self, url, **_kwargs):
                self.get_calls += 1
                if "geocode" in url:
                    return TomTomJsonResponse({"results": [{"position": {"lat": 19.2, "lon": 72.97}}]})
                return TomTomJsonResponse({
                    "routes": [{
                        "summary": {
                            "travelTimeInSeconds": 2200,
                            "noTrafficTravelTimeInSeconds": 2000,
                            "lengthInMeters": 22000,
                        }
                    }]
                })

        client = FakeFallbackClient()
        with (
            patch.object(settings, "TRAVEL_DATA_MODE", "live"),
            patch.object(settings, "GOOGLE_MAPS_API_KEY", "test-google-key"),
            patch.object(settings, "TOMTOM_API_KEY", "test-tomtom-key"),
            patch.object(travel.httpx, "AsyncClient", return_value=client),
        ):
            result = await travel.calculate_route(request)

        self.assertEqual(client.post_calls, 1)
        self.assertEqual(result["provider"], "TomTom Routing")
        self.assertEqual(result["durationWithTrafficSeconds"], 2200)
        self.assertEqual(result["trafficDelaySeconds"], 200)
        self.assertEqual(result["sourceState"], "TRANSIT TRAFFIC PREDICTION")
