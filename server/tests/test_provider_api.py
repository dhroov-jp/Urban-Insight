import unittest
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from server.app.config import settings
from server.app.routers import lighting, urban
from support import TOMTOM_SUCCESS_RESPONSE, WAQI_SUCCESS_RESPONSE


class FakeProviderResponse:
    def __init__(self, payload=None, status_code=200):
        self.payload = payload
        self.status_code = status_code

    def json(self):
        return self.payload


class FakeProviderClient:
    def __init__(self, response=None, error=None):
        self.response = response
        self.error = error

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return None

    async def get(self, *_args, **_kwargs):
        if self.error:
            raise self.error
        return self.response


class UrbanProviderAPITests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        app = FastAPI()
        app.include_router(urban.router, prefix="/api")
        cls.client = TestClient(app)

    def test_missing_provider_credentials_are_reported_as_demo(self):
        with (
            patch.object(settings, "TOMTOM_API_KEY", ""),
            patch.object(settings, "WAQI_API_KEY", ""),
        ):
            traffic = self.client.get("/api/urban/traffic?lat=19.076&lng=72.8777").json()
            aqi = self.client.get("/api/urban/aqi?lat=19.076&lng=72.8777").json()

        self.assertEqual(traffic["status"], "ok")
        self.assertTrue(traffic["is_mock"])
        self.assertEqual(traffic["source"], "Deterministic demo data")
        self.assertEqual(aqi["status"], "ok")
        self.assertTrue(aqi["is_mock"])
        self.assertEqual(aqi["source"], "Deterministic demo data")

    def test_real_provider_success_reports_source_and_observation_time(self):
        traffic_client = FakeProviderClient(FakeProviderResponse(TOMTOM_SUCCESS_RESPONSE))
        aqi_client = FakeProviderClient(FakeProviderResponse(WAQI_SUCCESS_RESPONSE))
        with (
            patch.object(settings, "TOMTOM_API_KEY", "test-key-not-a-secret"),
            patch.object(settings, "WAQI_API_KEY", "test-token-not-a-secret"),
            patch.object(urban.httpx, "AsyncClient", side_effect=[traffic_client, aqi_client]),
        ):
            traffic = self.client.get("/api/urban/traffic?lat=19.076&lng=72.8777").json()
            aqi = self.client.get("/api/urban/aqi?lat=19.076&lng=72.8777").json()

        self.assertFalse(traffic["is_mock"])
        self.assertEqual(traffic["source"], "TomTom Traffic Flow API")
        self.assertEqual(traffic["observed_at"], "2026-12-02T12:00:00Z")
        self.assertEqual(traffic["congestion_percentage"], 50)
        self.assertFalse(aqi["is_mock"])
        self.assertEqual(aqi["source"], "World Air Quality Index (WAQI)")
        self.assertEqual(aqi["aqi"], 42)
        self.assertEqual(aqi["observed_at"], "2026-12-02T12:00:00+05:30")

    def test_provider_timeouts_return_safe_error_states(self):
        timeout = httpx.TimeoutException("provider details must not escape")
        traffic_client = FakeProviderClient(error=timeout)
        aqi_client = FakeProviderClient(error=timeout)
        with (
            patch.object(settings, "TOMTOM_API_KEY", "test-key"),
            patch.object(settings, "WAQI_API_KEY", "test-token"),
            patch.object(urban.httpx, "AsyncClient", side_effect=[traffic_client, aqi_client]),
        ):
            traffic = self.client.get("/api/urban/traffic?lat=19.076&lng=72.8777").json()
            aqi = self.client.get("/api/urban/aqi?lat=19.076&lng=72.8777").json()

        self.assertEqual(traffic["status"], "error")
        self.assertFalse(traffic["is_mock"])
        self.assertNotIn("provider details", traffic["message"])
        self.assertEqual(aqi["status"], "error")
        self.assertFalse(aqi["is_mock"])


class LightingBaselineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        app = FastAPI()
        app.include_router(lighting.router, prefix="/api/lighting")
        cls.client = TestClient(app)

    def test_seeded_90d_readings_assess_baseline_and_classification(self):
        readings = [
            {"date": f"2026-11-{day:02d}", "radiance": 12.0 if day == 30 else 30.0, "is_cloudy": False, "is_seeded": True}
            for day in range(1, 31)
        ]
        with (
            patch.object(lighting.db, "get_nearest_lake", return_value=None),
            patch.object(lighting.db, "get_nearest_lighting_grids", return_value=[{"grid_id": "g_1", "land_use_class": "residential"}]),
            patch.object(lighting.db, "get_lighting_readings", return_value=readings),
        ):
            response = self.client.get("/api/lighting/check?lat=19.076&lng=72.8777")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["status"], "demo")
        self.assertTrue(payload["is_mock"])
        self.assertTrue(payload["is_baseline_seeded"])
        self.assertEqual(payload["baseline_average"], 30.0)
        self.assertEqual(payload["classification"], "Dimmer than usual")
        self.assertEqual(len(payload["history"]), 30)

    def test_real_90d_readings_assess_baseline_as_ok(self):
        readings = [
            {"date": f"2026-11-{day:02d}", "radiance": 31.0, "is_cloudy": False, "is_seeded": False}
            for day in range(1, 31)
        ]
        with (
            patch.object(lighting.db, "get_nearest_lake", return_value=None),
            patch.object(lighting.db, "get_nearest_lighting_grids", return_value=[{"grid_id": "g_1", "land_use_class": "road"}]),
            patch.object(lighting.db, "get_lighting_readings", return_value=readings),
        ):
            response = self.client.get("/api/lighting/check?lat=19.076&lng=72.8777")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["status"], "ok")
        self.assertFalse(payload["is_mock"])
        self.assertEqual(payload["baseline_average"], 31.0)
        self.assertEqual(payload["classification"], "Normally lit")

    def test_chronically_underlit_and_dimmer_thresholds(self):
        dimmer_readings = [
            {"date": f"2026-11-{day:02d}", "radiance": 27.0 if day == 30 else 30.0, "is_cloudy": False, "is_seeded": False}
            for day in range(1, 31)
        ]
        chronic_readings = [
            {"date": f"2026-11-{day:02d}", "radiance": 22.0 if day >= 27 else 30.0, "is_cloudy": False, "is_seeded": False}
            for day in range(1, 31)
        ]
        with (
            patch.object(lighting.db, "get_nearest_lake", return_value=None),
            patch.object(lighting.db, "get_nearest_lighting_grids", return_value=[{"grid_id": "g_1", "land_use_class": "road"}]),
            patch.object(lighting.db, "get_lighting_readings", side_effect=[dimmer_readings, chronic_readings]),
        ):
            dimmer_res = self.client.get("/api/lighting/check?lat=19.076&lng=72.8777").json()
            chronic_res = self.client.get("/api/lighting/check?lat=19.076&lng=72.8777").json()

        self.assertEqual(dimmer_res["classification"], "Dimmer than usual")
        self.assertEqual(chronic_res["classification"], "Chronically under-lit")
        self.assertNotIn("provider details", aqi["message"])

    def test_invalid_provider_payload_is_not_misreported_as_live_data(self):
        traffic_client = FakeProviderClient(FakeProviderResponse({"flowSegmentData": {"currentSpeed": "fast"}}))
        aqi_client = FakeProviderClient(FakeProviderResponse({
            "status": "ok",
            "data": {"aqi": "not-an-index", "city": {}, "time": {}},
        }))
        with (
            patch.object(settings, "TOMTOM_API_KEY", "test-key"),
            patch.object(settings, "WAQI_API_KEY", "test-token"),
            patch.object(urban.httpx, "AsyncClient", side_effect=[traffic_client, aqi_client]),
        ):
            traffic = self.client.get("/api/urban/traffic?lat=19.076&lng=72.8777").json()
            aqi = self.client.get("/api/urban/aqi?lat=19.076&lng=72.8777").json()

        self.assertEqual(traffic["status"], "error")
        self.assertFalse(traffic["is_mock"])
        self.assertEqual(aqi["status"], "error")
        self.assertFalse(aqi["is_mock"])


class LightingBaselineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        app = FastAPI()
        app.include_router(lighting.router, prefix="/api/lighting")
        cls.client = TestClient(app)

    def test_seeded_90d_readings_assess_baseline_and_classification(self):
        readings = [
            {"date": f"2026-11-{day:02d}", "radiance": 12.0 if day == 30 else 30.0, "is_cloudy": False, "is_seeded": True}
            for day in range(1, 31)
        ]
        with (
            patch.object(lighting.db, "get_nearest_lake", return_value=None),
            patch.object(lighting.db, "get_nearest_lighting_grids", return_value=[{"grid_id": "g_1", "land_use_class": "residential"}]),
            patch.object(lighting.db, "get_lighting_readings", return_value=readings),
        ):
            response = self.client.get("/api/lighting/check?lat=19.076&lng=72.8777")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["status"], "demo")
        self.assertTrue(payload["is_mock"])
        self.assertTrue(payload["is_baseline_seeded"])
        self.assertEqual(payload["baseline_average"], 30.0)
        self.assertEqual(payload["classification"], "Dimmer than usual")
        self.assertEqual(len(payload["history"]), 30)

    def test_real_90d_readings_assess_baseline_as_ok(self):
        readings = [
            {"date": f"2026-11-{day:02d}", "radiance": 31.0, "is_cloudy": False, "is_seeded": False}
            for day in range(1, 31)
        ]
        with (
            patch.object(lighting.db, "get_nearest_lake", return_value=None),
            patch.object(lighting.db, "get_nearest_lighting_grids", return_value=[{"grid_id": "g_1", "land_use_class": "road"}]),
            patch.object(lighting.db, "get_lighting_readings", return_value=readings),
        ):
            response = self.client.get("/api/lighting/check?lat=19.076&lng=72.8777")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["status"], "ok")
        self.assertFalse(payload["is_mock"])
        self.assertEqual(payload["baseline_average"], 31.0)
        self.assertEqual(payload["classification"], "Normally lit")

    def test_chronically_underlit_and_dimmer_thresholds(self):
        dimmer_readings = [
            {"date": f"2026-11-{day:02d}", "radiance": 27.0 if day == 30 else 30.0, "is_cloudy": False, "is_seeded": False}
            for day in range(1, 31)
        ]
        chronic_readings = [
            {"date": f"2026-11-{day:02d}", "radiance": 22.0 if day >= 27 else 30.0, "is_cloudy": False, "is_seeded": False}
            for day in range(1, 31)
        ]
        with (
            patch.object(lighting.db, "get_nearest_lake", return_value=None),
            patch.object(lighting.db, "get_nearest_lighting_grids", return_value=[{"grid_id": "g_1", "land_use_class": "road"}]),
            patch.object(lighting.db, "get_lighting_readings", side_effect=[dimmer_readings, chronic_readings]),
        ):
            dimmer_res = self.client.get("/api/lighting/check?lat=19.076&lng=72.8777").json()
            chronic_res = self.client.get("/api/lighting/check?lat=19.076&lng=72.8777").json()

        self.assertEqual(dimmer_res["classification"], "Dimmer than usual")
        self.assertEqual(chronic_res["classification"], "Chronically under-lit")

