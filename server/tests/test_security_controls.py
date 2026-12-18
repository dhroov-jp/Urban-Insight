import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

from fastapi import FastAPI, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.testclient import TestClient
import httpx
from starlette.requests import Request
from starlette.exceptions import HTTPException as StarletteHTTPException

from server.app import db
from server.app.config import Settings, settings
from server.app.main import app as api_app, request_validation_error, safe_http_error
from server.app.models import ConstructionCheckRequest
from server.app.routers import community, sessions, urban
from server.app.security import SESSION_HEADER, _requests, client_address, enforce_rate_limit
from server.app.services import sentinelhub_client
from support import INVALID_COORDINATES, INVALID_GEOJSON, VALID_POLYGON, valid_urbanpulse_report_payload

def _request(path="/api/community/reports", session_id=None, client=("127.0.0.1", 5000), headers=()):
    request_headers = [(b"host", b"testserver"), *headers]
    if session_id:
        request_headers.append((SESSION_HEADER.lower().encode(), session_id.encode()))
    request = Request({
        "type": "http",
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "server": ("testserver", 80),
        "client": client,
        "root_path": "",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": request_headers,
    })
    request.state.request_id = "security-test"
    return request

class InputValidationTests(unittest.TestCase):
    def test_invalid_coordinate_bounds_and_geojson_are_rejected(self):
        with self.assertRaises(ValueError):
            ConstructionCheckRequest(aoi=[
                INVALID_COORDINATES["longitude"],
                19,
                182,
                INVALID_COORDINATES["latitude"],
            ])
        with self.assertRaises(ValueError):
            ConstructionCheckRequest(aoi=INVALID_GEOJSON)
        with self.assertRaises(ValueError):
            ConstructionCheckRequest(aoi={
                "type": "Polygon",
                "coordinates": [[[72.8, 19.0], [72.9, 19.1], [72.8, 19.1], [72.9, 19.0], [72.8, 19.0]]],
            })
        self.assertEqual(ConstructionCheckRequest(aoi=VALID_POLYGON).aoi, VALID_POLYGON)

    def test_report_category_length_and_official_fields_are_rejected(self):
        payload = {
            "title": "Test issue",
            "category": "not-a-category",
            "description": "A valid report description",
            "latitude": 19.0,
            "longitude": 72.8,
        }
        with self.assertRaises(ValueError):
            community.ReportCreate(**payload)

        payload["category"] = "road_damage"
        payload["description"] = "x" * 1001
        with self.assertRaises(ValueError):
            community.ReportCreate(**payload)

        payload["description"] = "A valid report description"
        payload["official_verified"] = True
        with self.assertRaises(ValueError):
            community.ReportCreate(**payload)

    def test_urban_coordinate_query_is_range_validated(self):
        app = FastAPI()
        app.include_router(urban.router, prefix="/api")
        with TestClient(app) as client:
            response = client.get("/api/urban/traffic?lat=91&lng=72.8")
        self.assertEqual(response.status_code, 422)

class RateLimitAndProxyTests(unittest.TestCase):
    def setUp(self):
        _requests.clear()

    def test_rate_limit_returns_429(self):
        request = _request()
        enforce_rate_limit(request, "test", 1, 60)
        with self.assertRaises(HTTPException) as raised:
            enforce_rate_limit(request, "test", 1, 60)
        self.assertEqual(raised.exception.status_code, 429)
        self.assertIn("Retry-After", raised.exception.headers)

    def test_forwarded_address_is_trusted_only_for_configured_proxy(self):
        headers = ((b"x-forwarded-for", b"198.51.100.15"),)
        request = _request(client=("203.0.113.8", 8080), headers=headers)
        with patch.object(settings, "TRUSTED_PROXY_IPS", ["203.0.113.0/24"]):
            self.assertEqual(client_address(request), "198.51.100.15")
        with patch.object(settings, "TRUSTED_PROXY_IPS", []):
            self.assertEqual(client_address(request), "203.0.113.8")

class UrbanPulseProtectionTests(unittest.TestCase):
    def setUp(self):
        _requests.clear()

    def test_session_identity_is_private_and_repeat_votes_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(settings, "DATABASE_PATH", str(Path(directory) / "security.sqlite")):
                app = FastAPI()
                app.include_router(sessions.router)
                app.include_router(community.router)
                with TestClient(app) as client:
                    owner_session = client.post("/api/anonymous-session").json()
                    voter_session = client.post("/api/anonymous-session").json()
                    created = client.post(
                        "/api/community/reports",
                        headers={SESSION_HEADER: owner_session["session_id"]},
                        json=valid_urbanpulse_report_payload(),
                    ).json()["report"]
                    self.assertNotIn("anonymous_id", created)
                    self.assertNotIn("session_id", created)
                    self.assertEqual(created["session_display_id"], owner_session["display_id"])
                    self.assertEqual(created["status"], "SUBMITTED")
                    report_id = UUID(created["id"])

                    owner_vote = client.post(
                        f"/api/community/reports/{report_id}/vote",
                        headers={SESSION_HEADER: owner_session["session_id"]},
                        json={"vote": "confirm"},
                    )
                    self.assertEqual(owner_vote.status_code, 403)

                    first_vote = client.post(
                        f"/api/community/reports/{report_id}/vote",
                        headers={SESSION_HEADER: voter_session["session_id"]},
                        json={"vote": "confirm"},
                    )
                    self.assertEqual(first_vote.status_code, 200)
                    self.assertEqual(first_vote.json()["status"], "recorded")

                    duplicate_vote = client.post(
                        f"/api/community/reports/{report_id}/vote",
                        headers={SESSION_HEADER: voter_session["session_id"]},
                        json={"vote": "confirm"},
                    )
                    self.assertEqual(duplicate_vote.status_code, 409)

                feed = db.list_community_reports()
                self.assertNotIn("anonymous_id", feed[0])
                self.assertNotIn("session_id", feed[0])

    def test_duplicate_report_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(settings, "DATABASE_PATH", str(Path(directory) / "duplicate.sqlite")):
                app = FastAPI()
                app.include_router(sessions.router)
                app.include_router(community.router)
                with TestClient(app) as client:
                    session_id = client.post("/api/anonymous-session").json()["session_id"]
                    first = client.post(
                        "/api/community/reports",
                        headers={SESSION_HEADER: session_id},
                        json=valid_urbanpulse_report_payload(),
                    )
                    self.assertEqual(first.status_code, 201)
                    duplicate = client.post(
                        "/api/community/reports",
                        headers={SESSION_HEADER: session_id},
                        json=valid_urbanpulse_report_payload(),
                    )
                    self.assertEqual(duplicate.status_code, 409)

    def test_public_feed_does_not_expose_untrusted_photo_url_or_identity_columns(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(settings, "DATABASE_PATH", str(Path(directory) / "feed.sqlite")):
                now = "2026-01-01T00:00:00+00:00"
                db.create_community_report({
                    "id": "safe-id",
                    "anonymous_id": "private-voter-id",
                    "feature_type": "traffic",
                    "category": "traffic",
                    "message": "A blocked crossing needs attention",
                    "latitude": 19.0,
                    "longitude": 72.8,
                    "created_at": now,
                    "expires_at": "2099-01-01T00:00:00+00:00",
                    "photo_url": "https://private.example/photo.jpg",
                })
                report = db.list_community_reports()[0]
        self.assertNotIn("anonymous_id", report)
        self.assertNotIn("session_id", report)
        self.assertIsNone(report["photo_url"])
        self.assertEqual(report["status"], "SUBMITTED")

class ConfigurationAndSafeErrorTests(unittest.TestCase):
    def test_production_cors_and_persistent_path_requirements(self):
        persistent_dir = Path(tempfile.gettempdir()) / "urbaninsight-production"
        database_path = str(persistent_dir / "urbaninsight.sqlite3")
        thumbnail_dir = str(persistent_dir / "thumbnails")
        media_dir = str(persistent_dir / "urbanpulse_media")
        configured = Settings(
            APP_ENV="production",
            CORS_ORIGINS=["https://app.example.test"],
            DATABASE_PATH=database_path,
            THUMBNAIL_DIR=thumbnail_dir,
            MEDIA_DIR=media_dir,
        )
        self.assertEqual(configured.CORS_ORIGINS, ["https://app.example.test"])
        self.assertEqual(configured.MEDIA_DIR, media_dir)

        auto_media = Settings(
            APP_ENV="production",
            CORS_ORIGINS=["https://app.example.test"],
            DATABASE_PATH=database_path,
            THUMBNAIL_DIR=thumbnail_dir,
        )
        self.assertEqual(auto_media.MEDIA_DIR, str(Path(database_path).parent / "urbanpulse_media"))

        with self.assertRaises(ValueError):
            Settings(
                APP_ENV="production",
                CORS_ORIGINS=["http://localhost:3000"],
                DATABASE_PATH=database_path,
                THUMBNAIL_DIR=thumbnail_dir,
            )
        with self.assertRaises(ValueError):
            Settings(CORS_ORIGINS=["*"])

    def test_production_requires_explicit_persistent_paths_and_valid_log_level(self):
        persistent_dir = Path(tempfile.gettempdir()) / "urbaninsight-production"
        database_path = str(persistent_dir / "urbaninsight.sqlite3")
        thumbnail_dir = str(persistent_dir / "thumbnails")
        with self.assertRaisesRegex(ValueError, "DATABASE_PATH"):
            Settings(
                APP_ENV="production",
                CORS_ORIGINS=["https://app.example.test"],
            )
        with self.assertRaisesRegex(ValueError, "absolute"):
            Settings(
                APP_ENV="production",
                CORS_ORIGINS=["https://app.example.test"],
                DATABASE_PATH="relative/database.sqlite3",
                THUMBNAIL_DIR=thumbnail_dir,
            )
        with self.assertRaisesRegex(ValueError, "absolute"):
            Settings(
                APP_ENV="production",
                CORS_ORIGINS=["https://app.example.test"],
                DATABASE_PATH=database_path,
                THUMBNAIL_DIR=thumbnail_dir,
                MEDIA_DIR="relative/media",
            )
        configured = Settings(LOG_LEVEL="warning")
        self.assertEqual(configured.LOG_LEVEL, "WARNING")
        with self.assertRaisesRegex(ValueError, "LOG_LEVEL"):
            Settings(LOG_LEVEL="verbose")

    def test_cors_allows_configured_origin_only(self):
        app = FastAPI()
        app.add_middleware(
            CORSMiddleware,
            allow_origins=["https://app.example.test"],
            allow_credentials=True,
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["Content-Type", "X-Request-ID", SESSION_HEADER],
        )

        @app.get("/test")
        def test_endpoint():
            return {"ok": True}

        with TestClient(app) as client:
            allowed = client.get("/test", headers={"Origin": "https://app.example.test"})
            rejected = client.get("/test", headers={"Origin": "https://evil.example.test"})
        self.assertEqual(allowed.headers["access-control-allow-origin"], "https://app.example.test")
        self.assertNotIn("access-control-allow-origin", rejected.headers)

    def test_http_errors_do_not_echo_provider_details(self):
        app = FastAPI()
        app.add_exception_handler(StarletteHTTPException, safe_http_error)

        @app.get("/provider")
        def provider_error():
            raise HTTPException(status_code=502, detail="private-token=do-not-return")

        with TestClient(app) as client:
            response = client.get("/provider")
        self.assertEqual(response.status_code, 502)
        self.assertNotIn("do-not-return", json.dumps(response.json()))

    def test_validation_errors_omit_input_values(self):
        app = FastAPI()
        app.add_exception_handler(RequestValidationError, request_validation_error)
        app.include_router(sessions.router)
        app.include_router(community.router)
        with TestClient(app) as client:
            session_id = client.post("/api/anonymous-session").json()["session_id"]
            response = client.post(
                "/api/community/reports",
                headers={SESSION_HEADER: session_id},
                json={
                    "feature_type": "traffic",
                    "category": "invalid",
                    "message": "sensitive user supplied text",
                    "latitude": 19,
                    "longitude": 72,
                },
            )
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("sensitive user supplied text", json.dumps(response.json()))

class APIHeadersTests(unittest.IsolatedAsyncioTestCase):
    async def test_health_response_has_request_id_and_security_headers(self):
        transport = httpx.ASGITransport(app=api_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            response = await client.get("/api/health")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.headers.get("x-request-id"))
        self.assertEqual(response.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(response.headers.get("x-frame-options"), "DENY")
        self.assertEqual(response.headers.get("content-security-policy"), "frame-ancestors 'none'")

    async def test_sentinel_hub_uses_backend_token_for_provider_authorization(self):
        from unittest.mock import AsyncMock

        with patch.object(
            sentinelhub_client,
            "get_access_token",
            AsyncMock(return_value="test-only-token"),
        ):
            headers = await sentinelhub_client._auth_headers(AsyncMock())
        self.assertEqual(headers["Authorization"], "Bearer test-only-token")
