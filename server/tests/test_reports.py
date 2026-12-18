import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from server.app import db
from server.app.config import settings
from server.app.models import LightingCheckResponse, LightingClassification
from server.app.routers import reports, sessions
from server.app.security import SESSION_HEADER, _requests
from server.app.services import report_builder

class ReportsAPITests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.database_path = str(Path(self.directory.name) / "reports.sqlite")
        self.database_patch = patch.object(settings, "DATABASE_PATH", self.database_path)
        self.database_patch.start()
        _requests.clear()
        app = FastAPI()
        app.include_router(sessions.router)
        app.include_router(reports.router)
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

    @staticmethod
    def payload(**overrides):
        return {
            "title": "Downtown area report",
            "description": "Compare the latest available observations.",
            "modules": ["population_density"],
            "areas": [{
                "id": "area-1",
                "name": "Downtown",
                "latitude": 19.076,
                "longitude": 72.8777,
                "selection_type": "point",
            }],
            **overrides,
        }

    def test_create_persist_list_private_history_and_pdf(self):
        with patch.object(
            db,
            "get_nearest_zone",
            return_value={
                "zone_name": "Test zone",
                "population_density": 12000,
                "crime_rate": 18,
            },
        ):
            created = self.client.post("/api/reports", json=self.payload())

        self.assertEqual(created.status_code, 201)
        report = created.json()["report"]
        self.assertEqual(report["areas"][0]["metrics"][0]["status"], "DEMO")
        self.assertEqual(report["areas"][0]["metrics"][0]["value"], 12000)
        listed = self.client.get("/api/reports?limit=1&offset=0")
        self.assertEqual(listed.status_code, 200)
        self.assertEqual(listed.json()["total"], 1)
        self.assertEqual(listed.json()["reports"][0]["id"], report["id"])
        self.assertEqual(self.other_client.get("/api/reports").json()["reports"], [])

        pdf = self.client.get(f"/api/reports/{report['id']}/pdf")
        self.assertEqual(pdf.status_code, 200)
        self.assertEqual(pdf.headers["content-type"], "application/pdf")
        self.assertTrue(pdf.content.startswith(b"%PDF-"))

    def test_rejects_invalid_coordinates_polygons_and_duplicate_modules(self):
        invalid_coordinates = self.payload()
        invalid_coordinates["areas"][0]["latitude"] = 91
        self.assertEqual(self.client.post("/api/reports", json=invalid_coordinates).status_code, 422)

        missing_boundary = self.payload()
        missing_boundary["areas"][0]["selection_type"] = "polygon"
        self.assertEqual(self.client.post("/api/reports", json=missing_boundary).status_code, 422)

        duplicate_modules = self.payload(modules=["population_density", "population_density"])
        self.assertEqual(self.client.post("/api/reports", json=duplicate_modules).status_code, 422)

    def test_report_history_is_paginated_and_owner_scoped_for_retrieval(self):
        with patch.object(db, "get_nearest_zone", return_value=None):
            first = self.client.post("/api/reports", json=self.payload()).json()["report"]
        self.assertIsNone(self.other_client.get(f"/api/reports/{first['id']}").json().get("report"))
        self.assertEqual(self.other_client.get(f"/api/reports/{first['id']}").status_code, 404)
        self.assertEqual(self.client.get("/api/reports?limit=1&offset=1").json()["reports"], [])

    def test_report_creation_rate_limit_is_enforced(self):
        with patch.object(settings, "RATE_LIMIT_REPORTS_PER_HOUR", 1), patch.object(
            db, "get_nearest_zone", return_value=None
        ):
            self.assertEqual(self.client.post("/api/reports", json=self.payload()).status_code, 201)
            self.assertEqual(self.client.post("/api/reports", json=self.payload()).status_code, 429)

    def test_lighting_response_model_is_normalized_and_demo_labeled(self):
        response = LightingCheckResponse(
            status="demo",
            classification=LightingClassification.NOT_EVALUATED,
            date_used="2026-12-01",
            radiance_value=12.5,
            is_baseline_seeded=True,
            is_mock=True,
            source="Seeded demo data",
        )
        with patch.object(report_builder.lighting, "check_lighting", return_value=response):
            report = self.client.post(
                "/api/reports",
                json=self.payload(modules=["lighting"]),
            )
        self.assertEqual(report.status_code, 201)
        metric = report.json()["report"]["areas"][0]["metrics"][0]
        self.assertEqual(metric["status"], "DEMO")
        self.assertEqual(metric["value"], 12.5)

if __name__ == "__main__":
    unittest.main()
