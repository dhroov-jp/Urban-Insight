from io import BytesIO
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from server.app import db
from server.app.config import settings
from server.app.routers import community, sessions
from server.app.security import SESSION_HEADER, _requests
from server.app.services.media_storage import LocalMediaStorage


def _make_image_bytes(image_format: str, size: tuple[int, int] = (24, 18), *, with_exif: bool = False) -> bytes:
    mode = "RGB" if image_format == "JPEG" else "RGBA"
    color = (16, 185, 129) if mode == "RGB" else (16, 185, 129, 255)
    img = Image.new(mode, size, color)
    buf = BytesIO()
    if with_exif and image_format == "JPEG":
        exif = Image.Exif()
        exif[0x010F] = "TestCameraMaker"
        exif[0x0110] = "TestCameraModel"
        exif[0x9003] = "2026:12:04 12:00:00"
        gps_ifd = exif.get_ifd(0x8825)
        gps_ifd[1] = "N"
        gps_ifd[2] = (19.0, 4.0, 33.0)
        gps_ifd[3] = "E"
        gps_ifd[4] = (72.0, 52.0, 40.0)
        img.save(buf, format="JPEG", exif=exif)
    else:
        img.save(buf, format=image_format)
    return buf.getvalue()


class AnonymousSessionAndUploadTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.database_path = str(Path(self.directory.name) / "sessions-uploads.sqlite")
        self.media_dir = str(Path(self.directory.name) / "media")
        self.database_patch = patch.object(settings, "DATABASE_PATH", self.database_path)
        self.media_patch = patch.object(settings, "MEDIA_DIR", self.media_dir)
        self.database_patch.start()
        self.media_patch.start()
        _requests.clear()
        self.app = FastAPI()
        self.app.include_router(sessions.router)
        self.app.include_router(community.router)
        self.client = TestClient(self.app)

    def tearDown(self):
        self.client.close()
        self.media_patch.stop()
        self.database_patch.stop()
        self.directory.cleanup()
        _requests.clear()

    def _new_session(self) -> dict:
        response = self.client.post("/api/anonymous-session")
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.headers.get("cache-control"), "no-store")
        return response.json()

    def test_new_website_loads_receive_unique_backend_generated_session_ids(self):
        first = self._new_session()
        second = self._new_session()
        self.assertNotEqual(first["session_id"], second["session_id"])
        self.assertEqual(str(UUID(first["session_id"])), first["session_id"])
        self.assertEqual(str(UUID(second["session_id"])), second["session_id"])
        self.assertTrue(first["display_id"].startswith("UIN-"))
        self.assertEqual(len(first["display_id"]), 12)
        self.assertNotEqual(first["display_id"], second["display_id"])

    def test_invalid_unknown_missing_and_expired_sessions_are_rejected_while_reports_persist(self):
        missing = self.client.post(
            "/api/community/reports",
            json={
                "title": "Water leak on street",
                "category": "water_leakage",
                "description": "Continuous pipe leakage near the main junction.",
                "latitude": 19.076,
                "longitude": 72.8777,
            },
        )
        self.assertEqual(missing.status_code, 401)

        malformed = self.client.post(
            "/api/community/reports",
            headers={SESSION_HEADER: "not-a-uuid"},
            json={
                "title": "Water leak on street",
                "category": "water_leakage",
                "description": "Continuous pipe leakage near the main junction.",
                "latitude": 19.076,
                "longitude": 72.8777,
            },
        )
        self.assertEqual(malformed.status_code, 401)

        unknown = self.client.post(
            "/api/community/reports",
            headers={SESSION_HEADER: "11111111-1111-4111-8111-111111111111"},
            json={
                "title": "Water leak on street",
                "category": "water_leakage",
                "description": "Continuous pipe leakage near the main junction.",
                "latitude": 19.076,
                "longitude": 72.8777,
            },
        )
        self.assertEqual(unknown.status_code, 401)

        session = self._new_session()
        created = self.client.post(
            "/api/community/reports",
            headers={SESSION_HEADER: session["session_id"]},
            json={
                "title": "Water leak on street",
                "category": "water_leakage",
                "description": "Continuous pipe leakage near the main junction.",
                "latitude": 19.076,
                "longitude": 72.8777,
            },
        )
        self.assertEqual(created.status_code, 201)
        report_id = created.json()["report_id"]

        expired_at = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
        with db._cursor() as conn:
            conn.execute(
                "UPDATE anonymous_sessions SET expires_at = ? WHERE session_id = ?",
                (expired_at, session["session_id"]),
            )

        expired_attempt = self.client.post(
            "/api/community/reports",
            headers={SESSION_HEADER: session["session_id"]},
            json={
                "title": "Second report after expiry",
                "category": "road_damage",
                "description": "Should be rejected because the session expired.",
                "latitude": 19.08,
                "longitude": 72.88,
            },
        )
        self.assertEqual(expired_attempt.status_code, 401)
        self.assertEqual(expired_attempt.json()["detail"]["code"], "SESSION_EXPIRED")

        # Issuing a new session cleans up expired sessions, yet existing report keeps its session ID.
        self._new_session()
        with db._cursor() as conn:
            row = conn.execute(
                "SELECT session_id, session_display_id FROM community_reports WHERE id = ?",
                (report_id,),
            ).fetchone()
            remaining_expired = conn.execute(
                "SELECT 1 FROM anonymous_sessions WHERE session_id = ?",
                (session["session_id"],),
            ).fetchone()
        self.assertIsNone(remaining_expired)
        self.assertEqual(row[0], session["session_id"])
        self.assertEqual(row[1], session["display_id"])

    def test_valid_jpeg_png_and_webp_photos_upload_and_strip_exif(self):
        for fmt, ext, mime in (
            ("JPEG", "jpg", "image/jpeg"),
            ("PNG", "png", "image/png"),
            ("WEBP", "webp", "image/webp"),
        ):
            with self.subTest(fmt=fmt):
                session = self._new_session()
                raw = _make_image_bytes(fmt, with_exif=(fmt == "JPEG"))
                if fmt == "JPEG":
                    with Image.open(BytesIO(raw)) as original:
                        self.assertGreater(len(original.getexif()), 0)

                response = self.client.post(
                    "/api/community/reports",
                    headers={SESSION_HEADER: session["session_id"]},
                    data={
                        "title": f"Incident with {fmt} photo",
                        "category": "road_damage",
                        "description": "Pothole photographed at the intersection today.",
                        "latitude": "19.076",
                        "longitude": "72.8777",
                        "location_name": "Test Junction",
                        "incident_at": "2026-12-04T12:00:00Z",
                    },
                    files={"photo": (f"../../evil_name.{ext}", raw, mime)},
                )
                self.assertEqual(response.status_code, 201)
                report = response.json()["report"]
                self.assertEqual(report["session_display_id"], session["display_id"])
                self.assertEqual(report["photo_url"], f"/api/community/reports/{report['id']}/photo")
                self.assertEqual(report["photo_mime_type"], mime)
                self.assertEqual(report["photo_width"], 24)
                self.assertEqual(report["photo_height"], 18)

                # Verify storage used random server filename, not user's traversal name.
                with db._cursor() as conn:
                    media_key = conn.execute(
                        "SELECT photo_media_key FROM community_reports WHERE id = ?",
                        (report["id"],),
                    ).fetchone()[0]
                self.assertNotIn("evil", media_key)
                self.assertNotIn("..", media_key)

                photo_response = self.client.get(report["photo_url"])
                self.assertEqual(photo_response.status_code, 200)
                self.assertEqual(photo_response.headers["content-type"], mime)
                self.assertEqual(photo_response.headers["x-content-type-options"], "nosniff")
                with Image.open(BytesIO(photo_response.content)) as served:
                    self.assertEqual(len(served.getexif()), 0)
                    self.assertEqual(served.size, (24, 18))

    def test_oversized_invalid_and_unsupported_uploads_are_rejected(self):
        session = self._new_session()
        headers = {SESSION_HEADER: session["session_id"]}
        base_data = {
            "title": "Blocked drainage",
            "category": "drainage_flooding",
            "description": "Stormwater drain is overflowing onto the road.",
            "latitude": "19.076",
            "longitude": "72.8777",
        }

        with patch.object(settings, "URBANPULSE_MAX_PHOTO_BYTES", 1024):
            oversized = self.client.post(
                "/api/community/reports",
                headers=headers,
                data=base_data,
                files={"photo": ("big.jpg", b"a" * 2048, "image/jpeg")},
            )
            self.assertEqual(oversized.status_code, 413)

        svg = self.client.post(
            "/api/community/reports",
            headers=headers,
            data=base_data,
            files={"photo": ("vector.svg", b'<svg xmlns="http://www.w3.org/2000/svg"></svg>', "image/svg+xml")},
        )
        self.assertEqual(svg.status_code, 422)

        html = self.client.post(
            "/api/community/reports",
            headers=headers,
            data=base_data,
            files={"photo": ("page.html", b"<!doctype html><script>alert(1)</script>", "text/html")},
        )
        self.assertEqual(html.status_code, 422)

        executable = self.client.post(
            "/api/community/reports",
            headers=headers,
            data=base_data,
            files={"photo": ("app.exe", b"MZ\x90\x00binary", "application/octet-stream")},
        )
        self.assertEqual(executable.status_code, 422)

        spoofed_jpeg = self.client.post(
            "/api/community/reports",
            headers=headers,
            data=base_data,
            files={"photo": ("fake.jpg", b"not actually a jpeg image", "image/jpeg")},
        )
        self.assertEqual(spoofed_jpeg.status_code, 422)

    def test_media_storage_blocks_path_traversal(self):
        storage = LocalMediaStorage(self.media_dir)
        for bad_key in ("../secret.jpg", "../../etc/passwd", "subdir/file.png", "nothex.jpg", "a" * 32 + ".svg"):
            with self.subTest(bad_key=bad_key):
                with self.assertRaises(ValueError):
                    storage.read(bad_key)

    def test_session_rotation_cannot_bypass_rate_limit_or_grant_moderator_access(self):
        report = self.client.post(
            "/api/community/reports",
            headers={SESSION_HEADER: self._new_session()["session_id"]},
            json={
                "title": "Public safety hazard",
                "category": "public_safety",
                "description": "Exposed electrical junction box near sidewalk.",
                "latitude": 19.076,
                "longitude": 72.8777,
            },
        ).json()["report"]

        # Rotating to a fresh session ID does NOT grant moderation privileges.
        fresh_session = self._new_session()
        mod_attempt = self.client.patch(
            f"/api/community/reports/{report['id']}/status",
            headers={SESSION_HEADER: fresh_session["session_id"]},
            json={"status": "RESOLVED"},
        )
        self.assertEqual(mod_attempt.status_code, 403)

        # Rotating to a new session ID does NOT bypass IP rate limiting.
        with patch.object(settings, "RATE_LIMIT_COMMUNITY_REPORTS_PER_HOUR", 1):
            second = self.client.post(
                "/api/community/reports",
                headers={SESSION_HEADER: self._new_session()["session_id"]},
                json={
                    "title": "Another hazard",
                    "category": "public_safety",
                    "description": "Another exposed junction box on the road.",
                    "latitude": 19.08,
                    "longitude": 72.88,
                },
            )
        self.assertEqual(second.status_code, 429)


if __name__ == "__main__":
    unittest.main()
