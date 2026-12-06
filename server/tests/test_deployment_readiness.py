import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from server.app import db, main
from server.app.config import settings
from server.app.services import http_client
from server.app.services import scheduler


class DeploymentReadinessTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.database_patch = patch.object(
            settings,
            "DATABASE_PATH",
            str(Path(self.directory.name) / "readiness.sqlite"),
        )
        self.database_patch.start()
        self.start_scheduler_patch = patch.object(main, "start_scheduler")
        self.stop_scheduler_patch = patch.object(main, "shutdown_scheduler")
        self.start_scheduler_patch.start()
        self.stop_scheduler_patch.start()
        self.client = TestClient(main.app)

    def tearDown(self):
        self.client.close()
        self.stop_scheduler_patch.stop()
        self.start_scheduler_patch.stop()
        self.database_patch.stop()
        self.directory.cleanup()

    def test_health_and_readiness_aliases(self):
        self.assertEqual(self.client.get("/health").json(), {"status": "ok"})
        self.assertEqual(self.client.get("/api/health").json(), {"status": "ok"})
        self.assertEqual(self.client.get("/ready").json(), {"status": "ready"})
        self.assertEqual(self.client.get("/api/ready").json(), {"status": "ready"})

    def test_readiness_returns_safe_response_when_database_is_unavailable(self):
        with patch.object(db, "check_database", side_effect=sqlite3.OperationalError("private/path/database")):
            response = self.client.get("/ready")
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json(), {"status": "not_ready", "dependency": "database"})
        self.assertNotIn("private/path/database", response.text)

    def test_shared_provider_client_is_reused_and_closed(self):
        async def verify_lifecycle():
            await http_client.open_shared_client()
            shared = http_client._client
            async with http_client.get_http_client(timeout=1) as first:
                async with http_client.get_http_client(timeout=1) as second:
                    self.assertIs(first, shared)
                    self.assertIs(second, shared)
            await http_client.close_shared_client()
            self.assertIsNone(http_client._client)

        import asyncio

        asyncio.run(verify_lifecycle())

    def test_scheduled_refresh_skips_provider_when_another_instance_holds_lease(self):
        import asyncio
        from unittest.mock import AsyncMock

        async def verify_lease():
            with (
                patch.object(db, "acquire_scheduled_job_lease", return_value=False),
                patch.object(scheduler, "refresh_reservoir_snapshot", new=AsyncMock()) as refresh,
            ):
                await scheduler.scheduled_scrape_job()
                refresh.assert_not_awaited()

        asyncio.run(verify_lease())


if __name__ == "__main__":
    unittest.main()
