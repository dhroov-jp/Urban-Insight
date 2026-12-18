import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from fastapi import FastAPI
from fastapi.testclient import TestClient

from server.app import db
from server.app.config import settings
from server.app.routers import community, sessions
from server.app.security import SESSION_HEADER, _requests
from support import VALID_COORDINATES, valid_urbanpulse_report_payload

class UrbanPulseAPITests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.database_path = str(Path(self.directory.name) / "urbanpulse.sqlite")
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
        self.session = self.client.post("/api/anonymous-session").json()
        self.headers = {SESSION_HEADER: self.session["session_id"]}

    def tearDown(self):
        self.client.close()
        self.media_patch.stop()
        self.database_patch.stop()
        self.directory.cleanup()
        _requests.clear()

    def create_report(self, *, headers=None, **overrides):
        payload = {**valid_urbanpulse_report_payload(), **overrides}
        return self.client.post(
            "/api/community/reports",
            json=payload,
            headers=headers if headers is not None else self.headers,
        )

    def test_report_creation_persists_and_returns_server_status_and_timestamps(self):
        response = self.create_report()
        self.assertEqual(response.status_code, 201)
        body = response.json()
        report = body["report"]
        self.assertEqual(body["report_id"], report["id"])
        self.assertEqual(report["status"], "SUBMITTED")
        self.assertEqual(report["title"], "Blocked crossing")
        self.assertEqual(report["description"], valid_urbanpulse_report_payload()["description"])
        self.assertEqual(report["support_count"], 0)
        self.assertEqual(report["created_at"], report["updated_at"])
        self.assertEqual(report["session_display_id"], self.session["display_id"])
        self.assertIsNone(report["photo_url"])
        self.assertNotIn("anonymous_id", report)
        self.assertNotIn("session_id", report)

        listing = self.client.get("/api/community/reports?category=road_damage").json()
        self.assertEqual(listing["total"], 1)
        self.assertEqual(listing["reports"][0]["id"], report["id"])
        self.assertEqual(listing["reports"][0]["session_display_id"], self.session["display_id"])
        self.assertEqual(listing["next_offset"], None)
        detail = self.client.get(f"/api/community/reports/{report['id']}").json()["report"]
        self.assertEqual(detail["title"], report["title"])
        history = self.client.get(f"/api/community/reports/{report['id']}/status-history").json()["history"]
        self.assertEqual([event["status"] for event in history], ["SUBMITTED"])

    def test_existing_reports_are_migrated_without_fabricating_session_ids(self):
        created_at = "2026-12-01T10:00:00+00:00"
        legacy_path = str(Path(self.directory.name) / "legacy-urbanpulse.sqlite")
        connection = sqlite3.connect(legacy_path)
        connection.execute(
            """
            CREATE TABLE community_reports (
                id TEXT PRIMARY KEY, anonymous_id TEXT NOT NULL, feature_type TEXT NOT NULL,
                category TEXT NOT NULL, message TEXT NOT NULL, latitude REAL NOT NULL,
                longitude REAL NOT NULL, location_name TEXT, created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'UNVERIFIED',
                moderation_status TEXT NOT NULL DEFAULT 'VISIBLE', photo_url TEXT
            )
            """
        )
        connection.execute(
            """
            INSERT INTO community_reports
            (id, anonymous_id, feature_type, category, message, latitude, longitude,
             created_at, expires_at, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "legacy-report",
                "private-id",
                "traffic",
                "traffic",
                "Community-confirmed road issue",
                19.076,
                72.8777,
                created_at,
                "2099-01-01T00:00:00+00:00",
                "COMMUNITY CONFIRMED",
            ),
        )
        connection.commit()
        connection.close()

        with patch.object(settings, "DATABASE_PATH", legacy_path):
            report = db.list_community_reports()[0]
            history = db.community_report_status_history("legacy-report")
        self.assertEqual(report["id"], "legacy-report")
        self.assertEqual(report["title"], "Community-confirmed road issue")
        self.assertEqual(report["status"], "SUBMITTED")
        self.assertEqual(report["updated_at"], created_at)
        self.assertIsNone(report["session_display_id"])
        self.assertIsNone(report["photo_url"])
        self.assertEqual([event["status"] for event in history], ["SUBMITTED"])

    def test_invalid_category_title_description_and_coordinates_are_rejected(self):
        invalid_payloads = [
            {**valid_urbanpulse_report_payload(), "category": "traffic"},
            {**valid_urbanpulse_report_payload(), "title": "  "},
            {**valid_urbanpulse_report_payload(), "description": "short"},
            {**valid_urbanpulse_report_payload(), "latitude": 91},
            {**valid_urbanpulse_report_payload(), "longitude": 181},
            {**valid_urbanpulse_report_payload(), "status": "RESOLVED"},
        ]
        with patch.object(settings, "RATE_LIMIT_COMMUNITY_REPORTS_PER_HOUR", 20):
            for payload in invalid_payloads:
                with self.subTest(payload=payload):
                    response = self.client.post("/api/community/reports", json=payload, headers=self.headers)
                    self.assertEqual(response.status_code, 422)

    def test_missing_session_id_is_rejected(self):
        response = self.create_report(headers={})
        self.assertEqual(response.status_code, 401)

    def test_duplicate_submission_is_rejected_for_the_same_anonymous_session(self):
        first = self.create_report()
        self.assertEqual(first.status_code, 201)
        duplicate = self.create_report()
        self.assertEqual(duplicate.status_code, 409)

    def test_feed_supports_search_status_category_pagination_and_nearby_filters(self):
        first = self.create_report()
        second = self.create_report(
            title="Streetlight out",
            category="streetlight_failure",
            description="A streetlight is not working on the next block.",
            latitude=19.12,
        )
        self.assertEqual((first.status_code, second.status_code), (201, 201))

        page = self.client.get("/api/community/reports?limit=1&offset=0").json()
        self.assertEqual(page["total"], 2)
        self.assertEqual(len(page["reports"]), 1)
        self.assertEqual(page["next_offset"], 1)

        filtered = self.client.get(
            "/api/community/reports?category=streetlight_failure&search=streetlight&status=OPEN"
        ).json()
        self.assertEqual(filtered["total"], 1)
        self.assertEqual(filtered["reports"][0]["title"], "Streetlight out")

        nearby = self.client.get(
            f"/api/community/reports?latitude={VALID_COORDINATES['latitude']}"
            f"&longitude={VALID_COORDINATES['longitude']}&radius_km=1"
        ).json()
        self.assertEqual(nearby["total"], 1)

    def test_support_is_persisted_once_and_report_owners_cannot_support_their_own(self):
        created = self.create_report().json()["report"]
        self.assertEqual(
            self.client.post(f"/api/community/reports/{created['id']}/support", headers=self.headers).status_code,
            403,
        )

        voter_session = self.client.post("/api/anonymous-session").json()
        voter_headers = {SESSION_HEADER: voter_session["session_id"]}
        first = self.client.post(f"/api/community/reports/{created['id']}/support", headers=voter_headers)
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.json()["support_count"], 1)
        duplicate = self.client.post(f"/api/community/reports/{created['id']}/support", headers=voter_headers)
        self.assertEqual(duplicate.status_code, 409)

        persisted = self.client.get("/api/community/reports").json()["reports"][0]
        self.assertEqual(persisted["support_count"], 1)

    def test_public_users_and_anonymous_sessions_cannot_change_report_status(self):
        report = self.create_report().json()["report"]
        public_response = self.client.patch(
            f"/api/community/reports/{report['id']}/status",
            json={"status": "RESOLVED", "note": "Fixed"},
        )
        self.assertEqual(public_response.status_code, 403)
        session_response = self.client.patch(
            f"/api/community/reports/{report['id']}/status",
            headers=self.headers,
            json={"status": "RESOLVED", "note": "Fixed"},
        )
        self.assertEqual(session_response.status_code, 403)
        current = self.client.get(f"/api/community/reports/{report['id']}").json()["report"]
        self.assertEqual(current["status"], "SUBMITTED")

    def test_rate_limit_blocks_excess_report_submissions(self):
        with patch.object(settings, "RATE_LIMIT_COMMUNITY_REPORTS_PER_HOUR", 1):
            first = self.create_report()
            second = self.create_report(
                title="Another road issue",
                description="Another damaged road surface reported nearby.",
                latitude=19.09,
            )
        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 429)

    def test_status_changes_record_a_timeline_and_reject_invalid_transitions(self):
        report = self.create_report().json()["report"]
        with self.assertRaises(ValueError):
            db.update_community_report_status(report["id"], "RESOLVED", "moderator-test", "Not allowed yet")

        reviewed = db.update_community_report_status(report["id"], "UNDER_REVIEW", "moderator-test", "Review started")
        self.assertEqual(reviewed["status"], "UNDER_REVIEW")
        history = db.community_report_status_history(report["id"])
        self.assertEqual([item["status"] for item in history], ["SUBMITTED", "UNDER_REVIEW"])

if __name__ == "__main__":
    unittest.main()
