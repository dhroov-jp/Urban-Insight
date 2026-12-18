import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from server.app import db
from server.app.config import settings
from server.app.routers import saved_locations, sessions
from server.app.security import SESSION_HEADER, _requests
from server.app.services.alert_evaluator import _evaluate_provider_metric

class SavedLocationsAPITests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.database_path = str(Path(self.directory.name) / "saved-locations.sqlite")
        self.database_patch = patch.object(settings, "DATABASE_PATH", self.database_path)
        self.database_patch.start()
        _requests.clear()
        app = FastAPI()
        app.include_router(sessions.router)
        app.include_router(saved_locations.router)
        base_client = TestClient(app)
        first_session = base_client.post("/api/anonymous-session").json()["session_id"]
        second_session = base_client.post("/api/anonymous-session").json()["session_id"]
        base_client.close()
        self.client = TestClient(app, headers={SESSION_HEADER: first_session})
        self.other_client = TestClient(app, headers={SESSION_HEADER: second_session})

    def tearDown(self):
        self.client.close()
        self.other_client.close()
        self.database_patch.stop()
        self.directory.cleanup()
        _requests.clear()

    def create_location(self, **overrides):
        payload = {
            "name": "Home",
            "latitude": 19.076,
            "longitude": 72.8777,
            **overrides,
        }
        return self.client.post("/api/saved-locations", json=payload)

    def test_create_list_update_preferences_and_duplicate_conflict(self):
        created = self.create_location()
        self.assertEqual(created.status_code, 201)
        location = created.json()["location"]
        self.assertEqual(location["name"], "Home")
        self.assertIsNone(location["latest_metrics"]["traffic"]["value"])
        self.assertEqual(self.client.get("/api/saved-locations").json()["locations"][0]["id"], location["id"])
        self.assertEqual(self.create_location(name="Nearby").status_code, 409)

        updated = self.client.put(
            f"/api/saved-locations/{location['id']}/preferences",
            json={
                "traffic_enabled": True,
                "traffic_threshold": 82,
                "air_quality_enabled": False,
                "air_quality_threshold": 150,
                "urbanpulse_enabled": True,
                "urbanpulse_radius_km": 4,
                "paused": False,
            },
        )
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(updated.json()["location"]["preferences"]["traffic_threshold"], 82)

        collision = self.create_location(name="Work", latitude=19.2, longitude=72.9).json()["location"]
        conflict = self.client.patch(
            f"/api/saved-locations/{collision['id']}",
            json={"latitude": 19.076, "longitude": 72.8777},
        )
        self.assertEqual(conflict.status_code, 409)

    def test_invalid_coordinates_and_owner_isolation(self):
        self.assertEqual(self.create_location(latitude=90.1).status_code, 422)
        self.assertEqual(self.create_location(longitude="Infinity").status_code, 422)
        location = self.create_location().json()["location"]
        self.assertEqual(self.client.patch(
            f"/api/saved-locations/{location['id']}",
            json={"name": None},
        ).status_code, 422)
        self.assertEqual(self.client.patch(
            f"/api/saved-locations/{location['id']}",
            json={"latitude": 19.1},
        ).status_code, 422)
        self.assertEqual(self.other_client.get("/api/saved-locations").json()["locations"], [])

    def test_alert_history_read_remove_and_manual_evaluation(self):
        location = self.create_location().json()["location"]
        with db._cursor() as connection:
            owner_id = connection.execute(
                "SELECT owner_id FROM saved_locations WHERE id=?",
                (location["id"],),
            ).fetchone()[0]
            connection.execute(
                """
                INSERT INTO personal_alert_history
                    (id, owner_id, location_id, alert_type, title, explanation, measured_value,
                     trigger_condition, source, observed_at, created_at, data_status,
                     source_event_id, fingerprint)
                VALUES (?, ?, ?, 'urbanpulse', ?, ?, NULL, ?, ?, ?, ?, 'COMMUNITY', ?, ?)
                """,
                (
                    str(uuid4()),
                    owner_id,
                    location["id"],
                    "Nearby civic report",
                    "A community report was filed nearby.",
                    "within 5 km",
                    "UrbanPulse community reports",
                    "2026-12-02T10:00:00+00:00",
                    "2026-12-02T10:00:00+00:00",
                    "source-report",
                    "fingerprint-1",
                ),
            )
        history = self.client.get("/api/alerts?limit=1").json()
        self.assertEqual(history["total"], 1)
        alert = history["alerts"][0]
        self.assertEqual(alert["data_status"], "COMMUNITY")
        self.assertFalse(alert["is_read"])
        self.assertEqual(self.client.patch(f"/api/alerts/{alert['id']}/read").status_code, 200)
        self.assertTrue(self.client.get("/api/alerts").json()["alerts"][0]["is_read"])
        self.assertEqual(self.client.delete(f"/api/alerts/{alert['id']}").status_code, 200)
        self.assertEqual(self.client.get("/api/alerts").json()["total"], 0)

        with patch.object(
            saved_locations,
            "evaluate_saved_locations",
            new=AsyncMock(return_value={"locations_evaluated": 1, "alerts_created": 0, "provider_failures": 0}),
        ) as evaluate:
            response = self.client.post("/api/alerts/evaluate")
        self.assertEqual(response.status_code, 200)
        evaluate.assert_awaited_once()

    def test_existing_database_schema_is_migrated(self):
        legacy_path = str(Path(self.directory.name) / "legacy-saved-locations.sqlite")
        connection = sqlite3.connect(legacy_path)
        connection.execute(
            """
            CREATE TABLE saved_location_alert_state (
                owner_id TEXT NOT NULL, location_id TEXT NOT NULL, alert_type TEXT NOT NULL,
                condition_active INTEGER NOT NULL DEFAULT 0, last_value REAL,
                last_observed_at TEXT, last_alert_at TEXT, last_checked_at TEXT,
                PRIMARY KEY (owner_id, location_id, alert_type)
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE personal_alert_history (
                id TEXT PRIMARY KEY, owner_id TEXT NOT NULL,
                location_id TEXT NOT NULL REFERENCES saved_locations(id) ON DELETE CASCADE,
                alert_type TEXT NOT NULL, title TEXT NOT NULL, explanation TEXT NOT NULL,
                measured_value REAL, trigger_condition TEXT NOT NULL, source TEXT NOT NULL,
                observed_at TEXT, created_at TEXT NOT NULL,
                data_status TEXT NOT NULL CHECK (data_status IN ('LIVE','CACHED','ESTIMATED','DEMO','UNAVAILABLE')),
                source_event_id TEXT, fingerprint TEXT NOT NULL, is_read INTEGER NOT NULL DEFAULT 0,
                hidden INTEGER NOT NULL DEFAULT 0, UNIQUE (owner_id, fingerprint)
            )
            """
        )
        connection.commit()
        connection.close()

        with patch.object(settings, "DATABASE_PATH", legacy_path):
            with db._cursor() as connection:
                alert_columns = {row[1] for row in connection.execute("PRAGMA table_info(saved_location_alert_state)")}
                alert_status_schema = connection.execute(
                    "SELECT sql FROM sqlite_master WHERE type='table' AND name='personal_alert_history'"
                ).fetchone()[0]
        self.assertTrue({"last_fetched_at", "last_source", "last_data_status"}.issubset(alert_columns))
        self.assertIn("'COMMUNITY'", alert_status_schema)

    def test_provider_evaluation_suppresses_mock_and_stale_observations(self):
        now = datetime.now(timezone.utc)
        fetched_at = now.isoformat()
        target = {
            "id": "location-1",
            "owner_id": "owner-1",
            "name": "Home",
            "traffic_threshold": 70,
            "air_quality_threshold": 150,
        }
        with patch.object(db, "update_alert_condition", return_value=True) as update:
            mocked = {
                "status": "ok",
                "is_mock": True,
                "fetched_at": fetched_at,
                "congestion_percentage": 90,
            }
            self.assertFalse(_evaluate_provider_metric(target, "traffic", mocked, now))
            stale = {
                "status": "ok",
                "is_mock": False,
                "fetched_at": (now - timedelta(minutes=11)).isoformat(),
                "congestion_percentage": 90,
            }
            self.assertFalse(_evaluate_provider_metric(target, "traffic", stale, now))
            fresh = {
                "status": "ok",
                "is_mock": False,
                "fetched_at": fetched_at,
                "observed_at": fetched_at,
                "congestion_percentage": 90,
                "source": "TomTom Traffic Flow API",
            }
            self.assertTrue(_evaluate_provider_metric(target, "traffic", fresh, now))
        update.assert_called_once()
        self.assertEqual(update.call_args.kwargs["fetched_at"], fetched_at)
        self.assertEqual(update.call_args.kwargs["data_status"], "ESTIMATED")

    def test_threshold_crossing_hysteresis_and_repeat_observation(self):
        location = self.create_location().json()["location"]
        with db._cursor() as connection:
            owner_id = connection.execute(
                "SELECT owner_id FROM saved_locations WHERE id=?",
                (location["id"],),
            ).fetchone()[0]
        target = db.list_alert_evaluation_targets(owner_id=owner_id, limit=1)[0]
        now = datetime.now(timezone.utc)
        arguments = {
            "target": target,
            "alert_type": "traffic",
            "threshold": 70,
            "hysteresis": 5,
            "source": "TomTom Traffic Flow API",
            "data_status": "ESTIMATED",
            "cooldown_seconds": 0,
        }
        self.assertTrue(db.update_alert_condition(
            **arguments, value=80, observed_at=now.isoformat(), fetched_at=now.isoformat()
        ))
        self.assertFalse(db.update_alert_condition(
            **arguments, value=82, observed_at=now.isoformat(), fetched_at=now.isoformat()
        ))
        self.assertFalse(db.update_alert_condition(
            **arguments,
            value=64,
            observed_at=(now + timedelta(minutes=1)).isoformat(),
            fetched_at=(now + timedelta(minutes=1)).isoformat(),
        ))
        self.assertTrue(db.update_alert_condition(
            **arguments,
            value=75,
            observed_at=(now + timedelta(minutes=2)).isoformat(),
            fetched_at=(now + timedelta(minutes=2)).isoformat(),
        ))
        owner_alerts, total, _ = db.list_personal_alert_history(owner_id, limit=10)
        self.assertEqual(total, 2)
        self.assertEqual([alert["data_status"] for alert in owner_alerts], ["ESTIMATED", "ESTIMATED"])

    def test_scheduler_lease_blocks_concurrent_workers(self):
        self.assertTrue(db.acquire_scheduled_job_lease("test-job", "worker-a", lease_seconds=60))
        self.assertFalse(db.acquire_scheduled_job_lease("test-job", "worker-b", lease_seconds=60))
        db.release_scheduled_job_lease("test-job", "worker-a")
        self.assertTrue(db.acquire_scheduled_job_lease("test-job", "worker-b", lease_seconds=60))

if __name__ == "__main__":
    unittest.main()
