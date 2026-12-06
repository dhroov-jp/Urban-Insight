"""
SQLite-backed cache for construction-activity results.

Deliberately isolated behind a tiny repository interface (get/set) so this
can be swapped for a PostGIS-backed implementation later without touching
the router or the analysis service: replace the two functions below with
equivalents that run `INSERT ... ON CONFLICT` / `SELECT` against a Postgres
table (ideally with a `geometry(MultiPolygon, 4326)` column instead of the
GeoJSON-text column used here, so you can index and query spatially).
"""
import hashlib
import json
import math
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional
from uuid import uuid4

from .config import settings

_SCHEMA = """
CREATE TABLE IF NOT EXISTS construction_checks (
    cache_key TEXT PRIMARY KEY,      -- hash(aoi) + before_date + after_date + threshold
    aoi_hash TEXT NOT NULL,
    before_date TEXT NOT NULL,
    after_date TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_construction_checks_aoi_hash
    ON construction_checks (aoi_hash);

CREATE TABLE IF NOT EXISTS lakes (
    lake_name TEXT PRIMARY KEY,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    full_capacity_ml REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS reservoir_readings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lake_name TEXT NOT NULL REFERENCES lakes(lake_name),
    date TEXT NOT NULL,
    percent_stock REAL NOT NULL,
    content_ml REAL NOT NULL,
    rainfall_mm_24hr REAL NOT NULL,
    source_url TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reservoir_readings_lake_date
    ON reservoir_readings (lake_name, date);

CREATE TABLE IF NOT EXISTS overflow_events (
    lake_name TEXT NOT NULL REFERENCES lakes(lake_name),
    year INTEGER NOT NULL,
    overflow_date TEXT NOT NULL,
    PRIMARY KEY (lake_name, year)
);

CREATE TABLE IF NOT EXISTS mumbai_zones (
    zone_name TEXT PRIMARY KEY,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    population_density REAL NOT NULL,
    crime_rate REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS lighting_grids (
    grid_id TEXT PRIMARY KEY,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    land_use_class TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lighting_readings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    grid_id TEXT NOT NULL REFERENCES lighting_grids(grid_id),
    date TEXT NOT NULL,
    radiance REAL NOT NULL,
    is_cloudy BOOLEAN NOT NULL,
    is_seeded BOOLEAN NOT NULL DEFAULT 0,
    UNIQUE(grid_id, date)
);

CREATE TABLE IF NOT EXISTS anonymous_sessions (
    session_id TEXT PRIMARY KEY,
    display_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_anonymous_sessions_expires_at
    ON anonymous_sessions (expires_at);

CREATE TABLE IF NOT EXISTS community_reports (
    id TEXT PRIMARY KEY,
    anonymous_id TEXT NOT NULL,
    session_id TEXT,
    session_display_id TEXT,
    feature_type TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    location_name TEXT,
    incident_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'SUBMITTED',
    moderation_status TEXT NOT NULL DEFAULT 'VISIBLE',
    photo_url TEXT,
    photo_media_key TEXT,
    photo_mime_type TEXT,
    photo_width INTEGER,
    photo_height INTEGER
);
CREATE INDEX IF NOT EXISTS idx_community_reports_feed
    ON community_reports (feature_type, created_at);
CREATE INDEX IF NOT EXISTS idx_community_reports_status_feed
    ON community_reports (status, created_at);
CREATE INDEX IF NOT EXISTS idx_community_reports_category_feed
    ON community_reports (category, created_at);
CREATE INDEX IF NOT EXISTS idx_community_reports_location
    ON community_reports (latitude, longitude);

CREATE TABLE IF NOT EXISTS community_report_votes (
    report_id TEXT NOT NULL REFERENCES community_reports(id),
    anonymous_id TEXT NOT NULL,
    vote TEXT NOT NULL CHECK (vote IN ('confirm', 'disagree')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (report_id, anonymous_id)
);

CREATE TABLE IF NOT EXISTS community_report_supports (
    report_id TEXT NOT NULL REFERENCES community_reports(id),
    anonymous_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (report_id, anonymous_id)
);

CREATE TABLE IF NOT EXISTS community_report_status_history (
    report_id TEXT NOT NULL REFERENCES community_reports(id),
    status TEXT NOT NULL,
    previous_status TEXT,
    changed_at TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    note TEXT,
    PRIMARY KEY (report_id, changed_at)
);

CREATE TABLE IF NOT EXISTS community_report_replies (
    id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL REFERENCES community_reports(id),
    anonymous_id TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS saved_locations (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
    latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    description TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_evaluated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_saved_locations_owner_updated
    ON saved_locations (owner_id, updated_at);

CREATE TABLE IF NOT EXISTS saved_location_alert_preferences (
    location_id TEXT PRIMARY KEY REFERENCES saved_locations(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    traffic_enabled INTEGER NOT NULL DEFAULT 1 CHECK (traffic_enabled IN (0, 1)),
    traffic_threshold REAL NOT NULL DEFAULT 70 CHECK (traffic_threshold BETWEEN 1 AND 100),
    air_quality_enabled INTEGER NOT NULL DEFAULT 1 CHECK (air_quality_enabled IN (0, 1)),
    air_quality_threshold INTEGER NOT NULL DEFAULT 150 CHECK (air_quality_threshold BETWEEN 50 AND 500),
    urbanpulse_enabled INTEGER NOT NULL DEFAULT 1 CHECK (urbanpulse_enabled IN (0, 1)),
    urbanpulse_radius_km REAL NOT NULL DEFAULT 5 CHECK (urbanpulse_radius_km BETWEEN 0.1 AND 100),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_location_alert_preferences_owner
    ON saved_location_alert_preferences (owner_id, paused);

CREATE TABLE IF NOT EXISTS personal_alert_history (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    location_id TEXT NOT NULL REFERENCES saved_locations(id) ON DELETE CASCADE,
    alert_type TEXT NOT NULL CHECK (alert_type IN ('traffic', 'air_quality', 'urbanpulse')),
    title TEXT NOT NULL,
    explanation TEXT NOT NULL,
    measured_value REAL,
    trigger_condition TEXT NOT NULL,
    source TEXT NOT NULL,
    observed_at TEXT,
    created_at TEXT NOT NULL,
    data_status TEXT NOT NULL CHECK (data_status IN ('LIVE', 'CACHED', 'ESTIMATED', 'DEMO', 'UNAVAILABLE', 'COMMUNITY')),
    source_event_id TEXT,
    fingerprint TEXT NOT NULL,
    is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
    hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
    UNIQUE (owner_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_personal_alert_history_owner_created
    ON personal_alert_history (owner_id, hidden, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_personal_alert_history_owner_unread
    ON personal_alert_history (owner_id, hidden, is_read);

CREATE TABLE IF NOT EXISTS saved_location_alert_state (
    owner_id TEXT NOT NULL,
    location_id TEXT NOT NULL REFERENCES saved_locations(id) ON DELETE CASCADE,
    alert_type TEXT NOT NULL CHECK (alert_type IN ('traffic', 'air_quality', 'urbanpulse')),
    condition_active INTEGER NOT NULL DEFAULT 0 CHECK (condition_active IN (0, 1)),
    last_value REAL,
    last_observed_at TEXT,
    last_fetched_at TEXT,
    last_source TEXT,
    last_data_status TEXT,
    last_alert_at TEXT,
    last_checked_at TEXT,
    PRIMARY KEY (owner_id, location_id, alert_type)
);

CREATE TABLE IF NOT EXISTS scheduled_job_leases (
    job_name TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    lease_until REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS generated_reports (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
    area_summary TEXT NOT NULL,
    modules_json TEXT NOT NULL,
    report_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_generated_reports_owner_created
    ON generated_reports (owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS auth_users (
    subject TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_user_roles (
    subject TEXT PRIMARY KEY REFERENCES auth_users(subject) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('verified_user', 'moderator', 'admin')),
    assigned_by TEXT NOT NULL,
    assigned_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_revoked_sessions (
    session_id TEXT PRIMARY KEY,
    subject TEXT NOT NULL REFERENCES auth_users(subject) ON DELETE CASCADE,
    revoked_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_revoked_sessions_expiry
    ON auth_revoked_sessions (expires_at);

CREATE TABLE IF NOT EXISTS admin_role_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_subject TEXT NOT NULL,
    target_subject TEXT NOT NULL,
    previous_role TEXT,
    new_role TEXT NOT NULL,
    changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_role_audit_changed_at
    ON admin_role_audit (changed_at DESC);

CREATE TRIGGER IF NOT EXISTS community_reports_validate_coordinates_insert
BEFORE INSERT ON community_reports
WHEN NEW.latitude < -90 OR NEW.latitude > 90 OR NEW.longitude < -180 OR NEW.longitude > 180
BEGIN
    SELECT RAISE(ABORT, 'Invalid community report coordinates');
END;

CREATE TRIGGER IF NOT EXISTS saved_locations_validate_coordinates_insert
BEFORE INSERT ON saved_locations
WHEN NEW.latitude < -90 OR NEW.latitude > 90 OR NEW.longitude < -180 OR NEW.longitude > 180
BEGIN
    SELECT RAISE(ABORT, 'Invalid saved location coordinates');
END;

CREATE TRIGGER IF NOT EXISTS saved_locations_validate_coordinates_update
BEFORE UPDATE OF latitude, longitude ON saved_locations
WHEN NEW.latitude < -90 OR NEW.latitude > 90 OR NEW.longitude < -180 OR NEW.longitude > 180
BEGIN
    SELECT RAISE(ABORT, 'Invalid saved location coordinates');
END;

CREATE TRIGGER IF NOT EXISTS community_reports_validate_coordinates_update
BEFORE UPDATE OF latitude, longitude ON community_reports
WHEN NEW.latitude < -90 OR NEW.latitude > 90 OR NEW.longitude < -180 OR NEW.longitude > 180
BEGIN
    SELECT RAISE(ABORT, 'Invalid community report coordinates');
END;
"""



def _connect() -> sqlite3.Connection:
    Path(settings.DATABASE_PATH).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(
        settings.DATABASE_PATH,
        timeout=settings.DATABASE_BUSY_TIMEOUT_MS / 1000,
    )
    conn.execute(f"PRAGMA busy_timeout={settings.DATABASE_BUSY_TIMEOUT_MS};")
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


def check_database() -> None:
    connection = sqlite3.connect(
        settings.DATABASE_PATH,
        timeout=settings.DATABASE_BUSY_TIMEOUT_MS / 1000,
    )
    try:
        connection.execute("BEGIN IMMEDIATE")
        connection.rollback()
    finally:
        connection.close()


def _ensure_lighting_schema(conn: sqlite3.Connection) -> None:
    try:
        conn.execute("SELECT is_seeded FROM lighting_readings LIMIT 1")
    except sqlite3.DatabaseError:
        conn.execute("ALTER TABLE lighting_readings ADD COLUMN is_seeded BOOLEAN NOT NULL DEFAULT 0")


def _ensure_community_schema(conn: sqlite3.Connection) -> None:
    columns = {row[1] for row in conn.execute("PRAGMA table_info(community_reports)")}
    if "title" not in columns:
        conn.execute("ALTER TABLE community_reports ADD COLUMN title TEXT NOT NULL DEFAULT ''")
    if "updated_at" not in columns:
        conn.execute("ALTER TABLE community_reports ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''")
    for col_name, col_type in (
        ("session_id", "TEXT"),
        ("session_display_id", "TEXT"),
        ("incident_at", "TEXT"),
        ("photo_media_key", "TEXT"),
        ("photo_mime_type", "TEXT"),
        ("photo_width", "INTEGER"),
        ("photo_height", "INTEGER"),
    ):
        if col_name not in columns:
            conn.execute(f"ALTER TABLE community_reports ADD COLUMN {col_name} {col_type}")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_community_reports_session_id ON community_reports (session_id)"
    )
    conn.execute(
        "UPDATE community_reports SET title=substr(message, 1, 120) WHERE title=''"
    )
    conn.execute(
        "UPDATE community_reports SET updated_at=created_at WHERE updated_at=''"
    )
    history_columns = {row[1] for row in conn.execute("PRAGMA table_info(community_report_status_history)")}
    if "previous_status" not in history_columns:
        conn.execute("ALTER TABLE community_report_status_history ADD COLUMN previous_status TEXT")
    conn.execute(
        "UPDATE community_reports SET status='SUBMITTED' WHERE status IN ('UNVERIFIED', 'COMMUNITY CONFIRMED')"
    )
    conn.execute(
        """
        INSERT OR IGNORE INTO community_report_status_history
            (report_id, status, changed_at, changed_by, note)
        SELECT id, status, created_at, 'system', 'Imported existing community report'
        FROM community_reports
        """
    )


def _ensure_saved_location_alert_schema(conn: sqlite3.Connection) -> None:
    columns = {row[1] for row in conn.execute("PRAGMA table_info(saved_location_alert_state)")}
    migrations = {
        "last_fetched_at": "TEXT",
        "last_source": "TEXT",
        "last_data_status": "TEXT",
    }
    for column, sql_type in migrations.items():
        if column not in columns:
            conn.execute(f"ALTER TABLE saved_location_alert_state ADD COLUMN {column} {sql_type}")


def _ensure_personal_alert_status_schema(conn: sqlite3.Connection) -> None:
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='personal_alert_history'"
    ).fetchone()
    if not row or "'COMMUNITY'" in row[0]:
        return
    conn.execute(
        """
        CREATE TABLE personal_alert_history_new (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            location_id TEXT NOT NULL REFERENCES saved_locations(id) ON DELETE CASCADE,
            alert_type TEXT NOT NULL CHECK (alert_type IN ('traffic', 'air_quality', 'urbanpulse')),
            title TEXT NOT NULL,
            explanation TEXT NOT NULL,
            measured_value REAL,
            trigger_condition TEXT NOT NULL,
            source TEXT NOT NULL,
            observed_at TEXT,
            created_at TEXT NOT NULL,
            data_status TEXT NOT NULL CHECK (
                data_status IN ('LIVE', 'CACHED', 'ESTIMATED', 'DEMO', 'UNAVAILABLE', 'COMMUNITY')
            ),
            source_event_id TEXT,
            fingerprint TEXT NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
            hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
            UNIQUE (owner_id, fingerprint)
        )
        """
    )
    conn.execute(
        """
        INSERT INTO personal_alert_history_new
        SELECT id, owner_id, location_id, alert_type, title, explanation, measured_value,
            trigger_condition, source, observed_at, created_at, data_status, source_event_id,
            fingerprint, is_read, hidden
        FROM personal_alert_history
        """
    )
    conn.execute("DROP TABLE personal_alert_history")
    conn.execute("ALTER TABLE personal_alert_history_new RENAME TO personal_alert_history")
    conn.execute(
        "CREATE INDEX idx_personal_alert_history_owner_created "
        "ON personal_alert_history (owner_id, hidden, created_at DESC)"
    )
    conn.execute(
        "CREATE INDEX idx_personal_alert_history_owner_unread "
        "ON personal_alert_history (owner_id, hidden, is_read)"
    )


def _seed_historical_data(conn: sqlite3.Connection) -> None:
    from datetime import date, timedelta
    import random

    # 1. Seed overflow events
    overflows = [
        ('Tulsi', 2023, '2023-07-20'),
        ('Tulsi', 2024, '2024-07-25'),
        ('Tulsi', 2025, '2025-07-15'),
        ('Tulsi', 2026, '2026-07-18'),
        ('Vihar', 2023, '2023-07-26'),
        ('Vihar', 2024, '2024-08-02'),
        ('Vihar', 2025, '2025-07-24'),
        ('Vihar', 2026, '2026-07-28'),
        ('Tansa', 2023, '2023-07-29'),
        ('Tansa', 2024, '2024-08-05'),
        ('Tansa', 2025, '2025-07-31'),
        ('Tansa', 2026, '2026-08-02'),
        ('Modak Sagar', 2023, '2023-07-27'),
        ('Modak Sagar', 2024, '2024-08-04'),
        ('Modak Sagar', 2025, '2025-07-26'),
        ('Modak Sagar', 2026, '2026-07-30'),
        ('Middle Vaitarna', 2024, '2024-08-15'),
        ('Middle Vaitarna', 2025, '2025-08-10'),
        ('Bhatsa', 2024, '2024-09-02'),
        ('Bhatsa', 2025, '2025-08-25')
    ]
    cursor = conn.cursor()
    cursor.executemany(
        "INSERT OR IGNORE INTO overflow_events (lake_name, year, overflow_date) VALUES (?, ?, ?)",
        overflows
    )

    # 2. Seed past 90 days of reservoir readings (simulating monsoon progression)
    lakes_info = {
        'Upper Vaitarna': {'cap': 227047.0, 'start': 15.0, 'rain_scale': 15.0},
        'Modak Sagar': {'cap': 128925.0, 'start': 22.0, 'rain_scale': 20.0},
        'Tansa': {'cap': 145080.0, 'start': 18.0, 'rain_scale': 18.0},
        'Middle Vaitarna': {'cap': 193530.0, 'start': 12.0, 'rain_scale': 15.0},
        'Bhatsa': {'cap': 717037.0, 'start': 25.0, 'rain_scale': 25.0},
        'Vihar': {'cap': 27698.0, 'start': 30.0, 'rain_scale': 12.0},
        'Tulsi': {'cap': 8046.0, 'start': 35.0, 'rain_scale': 10.0}
    }

    today = date(2026, 8, 12)
    readings = []

    for i in range(90, -1, -1):
        curr_date = today - timedelta(days=i)
        progress = (90 - i) / 90.0

        for name, info in lakes_info.items():
            cap = info['cap']
            start_pct = info['start']

            pct = start_pct + (92.0 - start_pct) * (progress ** 1.6)

            # Seed based on date to keep it deterministic
            random.seed(curr_date.toordinal() + hash(name))
            pct += random.uniform(-0.5, 0.5)
            pct = max(5.0, min(100.0, pct))

            content = (pct / 100.0) * cap

            is_rainy = random.uniform(0, 1) > 0.4
            if is_rainy:
                rain = random.uniform(5.0, info['rain_scale'] * 4)
                if progress > 0.4 and progress < 0.8:
                    rain *= 1.8
            else:
                rain = 0.0

            # If date is past the overflow date in 2026, set it to 100%
            if name in ['Tulsi', 'Vihar', 'Modak Sagar', 'Tansa']:
                ov_date_str = next((o[2] for o in overflows if o[0] == name and o[1] == 2026), None)
                if ov_date_str:
                    ov_date = date.fromisoformat(ov_date_str)
                    if curr_date >= ov_date:
                        pct = 100.0
                        content = cap

            readings.append((
                name,
                curr_date.isoformat(),
                round(pct, 2),
                round(content, 2),
                round(rain, 1),
                "",
                (curr_date.isoformat() + "T06:00:00")
            ))

    cursor.executemany(
        """
        INSERT OR IGNORE INTO reservoir_readings (lake_name, date, percent_stock, content_ml, rainfall_mm_24hr, source_url, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        readings
    )


@contextmanager
def _cursor():
    conn = _connect()
    try:
        conn.executescript(_SCHEMA)
        _ensure_lighting_schema(conn)
        _ensure_community_schema(conn)
        _ensure_saved_location_alert_schema(conn)
        _ensure_personal_alert_status_schema(conn)
        conn.commit()
        # Check if lakes are seeded
        cursor = conn.cursor()
        cursor.execute("SELECT COUNT(*) FROM lakes")
        count = cursor.fetchone()[0]
        if count == 0:
            cursor.executemany(
                "INSERT INTO lakes (lake_name, latitude, longitude, full_capacity_ml) VALUES (?, ?, ?, ?)",
                [
                    ('Upper Vaitarna', 19.8143, 73.5429, 227047.0),
                    ('Modak Sagar', 19.6923, 73.3443, 128925.0),
                    ('Tansa', 19.5589, 73.2624, 145080.0),
                    ('Middle Vaitarna', 19.7062, 73.4329, 193530.0),
                    ('Bhatsa', 19.5131, 73.4174, 717037.0),
                    ('Vihar', 19.1440, 72.9100, 27698.0),
                    ('Tulsi', 19.1910, 72.9173, 8046.0),
                ]
            )
            _seed_historical_data(conn)
        
        # Check if mumbai_zones are seeded
        cursor.execute("SELECT COUNT(*) FROM mumbai_zones")
        zone_count = cursor.fetchone()[0]
        if zone_count == 0:
            cursor.executemany(
                "INSERT INTO mumbai_zones (zone_name, latitude, longitude, population_density, crime_rate) VALUES (?, ?, ?, ?, ?)",
                [
                    ('Bandra', 19.0596, 72.8295, 40000.0, 45.0),
                    ('Dharavi', 19.0700, 72.8600, 300000.0, 35.0),
                    ('Andheri', 19.1136, 72.8697, 35000.0, 52.0),
                    ('Colaba', 18.9220, 72.8347, 18000.0, 28.0),
                    ('Dadar', 19.0200, 72.8400, 45000.0, 38.0),
                    ('Kurla', 19.0760, 72.8777, 28000.0, 65.0),
                    ('Powai', 19.1197, 72.9051, 12000.0, 18.0),
                    ('Colaba Fort', 18.9350, 72.8300, 22000.0, 32.0),
                    ('Santacruz', 19.0900, 72.8500, 20000.0, 26.0),
                    ('BKC', 19.0850, 72.8900, 50000.0, 15.0),
                    ('Wadala', 19.0100, 72.8600, 19000.0, 34.0),
                    ('Goregaon', 19.1500, 72.8500, 16000.0, 29.0),
                    ('Sion', 19.0400, 72.8600, 32000.0, 41.0),
                    ('Mahim', 19.0400, 72.8430, 25000.0, 33.0),
                ]
            )
        conn.commit()
        yield conn
        conn.commit()
    finally:
        conn.close()


def format_session_display_id(session_id: str) -> str:
    compact = session_id.replace("-", "").upper()[:8]
    return f"UIN-{compact}"


def create_anonymous_session(ttl_hours: int = 24) -> dict[str, str]:
    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()
    expires_at = (now + timedelta(hours=ttl_hours)).isoformat()
    session_id = str(uuid4())
    display_id = format_session_display_id(session_id)
    with _cursor() as conn:
        conn.execute("DELETE FROM anonymous_sessions WHERE expires_at <= ?", (now_iso,))
        conn.execute(
            """
            INSERT INTO anonymous_sessions
                (session_id, display_id, created_at, expires_at, last_seen_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (session_id, display_id, now_iso, expires_at, now_iso),
        )
    return {
        "session_id": session_id,
        "display_id": display_id,
        "created_at": now_iso,
        "expires_at": expires_at,
    }


def validate_anonymous_session(session_id: str) -> tuple[str, Optional[dict[str, str]]]:
    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            """
            SELECT session_id, display_id, created_at, expires_at, last_seen_at
            FROM anonymous_sessions
            WHERE session_id = ?
            """,
            (session_id,),
        ).fetchone()
        if not row:
            return "not_found", None
        try:
            expires_dt = datetime.fromisoformat(row["expires_at"])
            if expires_dt.tzinfo is None:
                expires_dt = expires_dt.replace(tzinfo=timezone.utc)
        except ValueError:
            return "expired", None
        if expires_dt <= now:
            return "expired", None
        conn.execute(
            "UPDATE anonymous_sessions SET last_seen_at = ? WHERE session_id = ?",
            (now_iso, session_id),
        )
    return "ok", {
        "session_id": row["session_id"],
        "display_id": row["display_id"],
        "created_at": row["created_at"],
        "expires_at": row["expires_at"],
        "last_seen_at": now_iso,
    }


def cleanup_expired_anonymous_sessions() -> int:
    now_iso = datetime.now(timezone.utc).isoformat()
    with _cursor() as conn:
        cursor = conn.execute("DELETE FROM anonymous_sessions WHERE expires_at <= ?", (now_iso,))
    return cursor.rowcount


def get_cached_result(cache_key: str, ttl_hours: int = settings.CACHE_TTL_HOURS) -> Optional[dict[str, Any]]:
    with _cursor() as conn:
        row = conn.execute(
            "SELECT result_json, created_at FROM construction_checks WHERE cache_key = ?",
            (cache_key,),
        ).fetchone()
    if not row:
        return None
    result_json, created_at = row
    age_hours = (time.time() - created_at) / 3600
    if age_hours > ttl_hours:
        return None
    return json.loads(result_json)


def set_cached_result(cache_key: str, aoi_hash: str, before_date: str, after_date: str, result: dict[str, Any]) -> None:
    with _cursor() as conn:
        conn.execute(
            """
            INSERT INTO construction_checks (cache_key, aoi_hash, before_date, after_date, result_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                result_json = excluded.result_json,
                created_at = excluded.created_at
            """,
            (cache_key, aoi_hash, before_date, after_date, json.dumps(result), time.time()),
        )


def create_community_report(report: dict[str, Any]) -> Optional[dict[str, Any]]:
    report.setdefault("title", report.get("message", "")[:120])
    with _cursor() as conn:
        conn.execute("BEGIN IMMEDIATE")
        cutoff = (datetime.now(timezone.utc) - timedelta(minutes=15)).isoformat()
        duplicate = conn.execute(
            """
            SELECT 1 FROM community_reports
            WHERE anonymous_id=?
              AND lower(title)=lower(?)
              AND lower(message)=lower(?)
              AND latitude BETWEEN ? AND ?
              AND longitude BETWEEN ? AND ?
              AND created_at >= ?
            LIMIT 1
            """,
            (
                report["anonymous_id"], report["title"], report["message"],
                report["latitude"] - 0.0005, report["latitude"] + 0.0005,
                report["longitude"] - 0.0005, report["longitude"] + 0.0005,
                cutoff,
            ),
        ).fetchone()
        if duplicate:
            return None
        conn.execute(
            """
            INSERT INTO community_reports
            (id, anonymous_id, session_id, session_display_id, feature_type, category, title, message,
             latitude, longitude, location_name, incident_at, created_at, updated_at, expires_at,
             status, moderation_status, photo_url, photo_media_key, photo_mime_type, photo_width, photo_height)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', 'VISIBLE', NULL, ?, ?, ?, ?)
            """,
            (
                report["id"],
                report["anonymous_id"],
                report.get("session_id"),
                report.get("session_display_id"),
                report["feature_type"],
                report["category"],
                report["title"],
                report["message"],
                report["latitude"],
                report["longitude"],
                report.get("location_name"),
                report.get("incident_at"),
                report["created_at"],
                report["created_at"],
                report["expires_at"],
                report.get("photo_media_key"),
                report.get("photo_mime_type"),
                report.get("photo_width"),
                report.get("photo_height"),
            ),
        )
        conn.execute(
            """
            INSERT INTO community_report_status_history
                (report_id, status, changed_at, changed_by, note)
            VALUES (?, 'SUBMITTED', ?, 'system', 'Report submitted by a community member')
            """,
            (report["id"], report["created_at"]),
        )
    report["status"] = "SUBMITTED"
    report["updated_at"] = report["created_at"]
    report["support_count"] = 0
    report["confirmations"] = 0
    report["disagreements"] = 0
    report["replies"] = 0
    return report


def has_recent_duplicate_community_report(
    anonymous_id: str,
    message: str,
    latitude: float,
    longitude: float,
) -> bool:
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=15)).isoformat()
    with _cursor() as conn:
        row = conn.execute(
            """
            SELECT 1
            FROM community_reports
            WHERE anonymous_id = ?
              AND message = ?
              AND latitude BETWEEN ? AND ?
              AND longitude BETWEEN ? AND ?
              AND created_at >= ?
            LIMIT 1
            """,
            (
                anonymous_id,
                message,
                latitude - 0.0001,
                latitude + 0.0001,
                longitude - 0.0001,
                longitude + 0.0001,
                cutoff,
            ),
        ).fetchone()
    return row is not None


def _public_community_report(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
    report = dict(row)
    report["description"] = report.pop("message")
    report.pop("anonymous_id", None)
    report.pop("session_id", None)
    report.pop("expires_at", None)
    report.pop("photo_url", None)
    media_key = report.pop("photo_media_key", None)
    if media_key:
        report["photo_url"] = f"/api/community/reports/{report['id']}/photo"
    else:
        report["photo_url"] = None
        report["photo_mime_type"] = None
        report["photo_width"] = None
        report["photo_height"] = None
    return report


def get_community_report_photo_meta(report_id: str) -> Optional[dict[str, Any]]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            """
            SELECT photo_media_key, photo_mime_type
            FROM community_reports
            WHERE id=? AND moderation_status='VISIBLE'
            """,
            (report_id,),
        ).fetchone()
    if not row or not row["photo_media_key"]:
        return None
    return {"photo_media_key": row["photo_media_key"], "photo_mime_type": row["photo_mime_type"]}


def query_community_reports(
    feature_type: Optional[str] = None,
    limit: int = 50,
    *,
    offset: int = 0,
    category: Optional[str] = None,
    status: Optional[str] = None,
    search: Optional[str] = None,
    sort: str = "latest",
    bbox: Optional[tuple[float, float, float, float]] = None,
    nearby: Optional[tuple[float, float, float]] = None,
) -> tuple[list[dict[str, Any]], int]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        query = """
            SELECT r.*,
              (SELECT COUNT(*) FROM community_report_votes v WHERE v.report_id=r.id AND v.vote='confirm') AS confirmations,
              (SELECT COUNT(*) FROM community_report_votes v WHERE v.report_id=r.id AND v.vote='disagree') AS disagreements,
              (SELECT COUNT(*) FROM community_report_replies p WHERE p.report_id=r.id) AS replies,
              (SELECT COUNT(*) FROM community_report_supports s WHERE s.report_id=r.id) AS support_count
              FROM community_reports r
        """
        filters: list[str] = ["r.moderation_status='VISIBLE'"]
        params: list[Any] = []
        if feature_type:
            filters.append("r.feature_type = ?")
            params.append(feature_type)
        if category:
            filters.append("r.category = ?")
            params.append(category)
        if status == "OPEN":
            filters.append("r.status NOT IN ('RESOLVED', 'REJECTED')")
        elif status:
            filters.append("r.status = ?")
            params.append(status)
        if search:
            filters.append("(lower(r.title) LIKE ? OR lower(r.message) LIKE ?)")
            term = f"%{search.lower()}%"
            params.extend((term, term))
        if bbox:
            south, west, north, east = bbox
            filters.append("r.latitude BETWEEN ? AND ? AND r.longitude BETWEEN ? AND ?")
            params.extend((south, north, west, east))
        if nearby:
            latitude, longitude, radius = nearby
            lat_delta = radius / 111.0
            longitude_scale = max(0.1, abs(math.cos(math.radians(latitude))))
            lng_delta = radius / (111.0 * longitude_scale)
            filters.append(
                """
                r.latitude BETWEEN ? AND ? AND r.longitude BETWEEN ? AND ?
                AND (((r.latitude - ?) * 111.0) * ((r.latitude - ?) * 111.0)
                  + ((r.longitude - ?) * ?) * ((r.longitude - ?) * ?)) <= (? * ?)
                """
            )
            params.extend((
                latitude - lat_delta,
                latitude + lat_delta,
                longitude - lng_delta,
                longitude + lng_delta,
                latitude,
                latitude,
                longitude,
                111.0 * longitude_scale,
                longitude,
                111.0 * longitude_scale,
                radius,
                radius,
            ))
        where = f" WHERE {' AND '.join(filters)}" if filters else ""
        count = conn.execute(
            "SELECT COUNT(*) FROM community_reports r" + where,
            params,
        ).fetchone()[0]
        order = {
            "latest": "r.created_at DESC",
            "most_supported": "support_count DESC, r.created_at DESC",
            "recently_resolved": "r.updated_at DESC, r.created_at DESC",
        }[sort]
        rows = conn.execute(
            query + where + f" ORDER BY {order} LIMIT ? OFFSET ?",
            [*params, max(1, min(limit, 100)), max(0, offset)],
        ).fetchall()
    return [_public_community_report(row) for row in rows], count


def list_community_reports(feature_type: Optional[str] = None, limit: int = 50) -> list[dict[str, Any]]:
    reports, _ = query_community_reports(feature_type, limit)
    return reports


def get_community_report(report_id: str) -> Optional[dict[str, Any]]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            """
            SELECT r.*,
              (SELECT COUNT(*) FROM community_report_votes v WHERE v.report_id=r.id AND v.vote='confirm') AS confirmations,
              (SELECT COUNT(*) FROM community_report_votes v WHERE v.report_id=r.id AND v.vote='disagree') AS disagreements,
              (SELECT COUNT(*) FROM community_report_replies p WHERE p.report_id=r.id) AS replies,
              (SELECT COUNT(*) FROM community_report_supports s WHERE s.report_id=r.id) AS support_count
            FROM community_reports r
            WHERE r.id=? AND r.moderation_status='VISIBLE'
            """,
            (report_id,),
        ).fetchone()
    return _public_community_report(row) if row else None


def community_report_status_history(report_id: str) -> list[dict[str, Any]]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """
            SELECT status, previous_status, changed_at, changed_by, note
            FROM community_report_status_history
            WHERE report_id=?
            ORDER BY changed_at ASC
            """,
            (report_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def list_moderation_audit(limit: int = 100) -> list[dict[str, Any]]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """
            SELECT report_id, status, previous_status, changed_at, changed_by, note
            FROM community_report_status_history
            WHERE changed_by != 'system'
            ORDER BY changed_at DESC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
    return [dict(row) for row in rows]


def support_community_report(report_id: str, anonymous_id: str) -> str:
    with _cursor() as conn:
        report = conn.execute(
            """
            SELECT anonymous_id FROM community_reports
            WHERE id=? AND moderation_status='VISIBLE'
            """,
            (report_id,),
        ).fetchone()
        if not report:
            return "not_found"
        if report[0] == anonymous_id:
            return "own_report"
        cursor = conn.execute(
            """
            INSERT OR IGNORE INTO community_report_supports (report_id, anonymous_id, created_at)
            VALUES (?, ?, ?)
            """,
            (report_id, anonymous_id, datetime.now(timezone.utc).isoformat()),
        )
    return "recorded" if cursor.rowcount > 0 else "duplicate"


def update_community_report_status(
    report_id: str,
    status: str,
    changed_by: str,
    note: Optional[str],
) -> Optional[dict[str, Any]]:
    now = datetime.now(timezone.utc).isoformat()
    transitions = {
        "SUBMITTED": {"UNDER_REVIEW", "ACKNOWLEDGED", "REJECTED"},
        "UNDER_REVIEW": {"ACKNOWLEDGED", "IN_PROGRESS", "RESOLVED", "REJECTED"},
        "ACKNOWLEDGED": {"IN_PROGRESS", "RESOLVED"},
        "IN_PROGRESS": {"RESOLVED"},
        "RESOLVED": {"IN_PROGRESS"},
        "REJECTED": set(),
    }
    with _cursor() as conn:
        current = conn.execute(
            "SELECT status FROM community_reports WHERE id=? AND moderation_status='VISIBLE'",
            (report_id,),
        ).fetchone()
        if not current:
            return None
        if status not in transitions.get(current[0], set()):
            raise ValueError(f"Invalid report status transition: {current[0]} -> {status}")
        cursor = conn.execute(
            """
            UPDATE community_reports
            SET status=?, updated_at=?
            WHERE id=? AND moderation_status='VISIBLE'
            """,
            (status, now, report_id),
        )
        if cursor.rowcount == 0:
            return None
        conn.execute(
            """
            INSERT INTO community_report_status_history
                (report_id, status, previous_status, changed_at, changed_by, note)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (report_id, status, current[0], now, changed_by, note),
        )
    return get_community_report(report_id)


def vote_on_community_report(report_id: str, anonymous_id: str, vote: str) -> bool | None:
    with _cursor() as conn:
        report = conn.execute(
            """
            SELECT anonymous_id FROM community_reports
            WHERE id=? AND moderation_status='VISIBLE' AND expires_at > ?
            """,
            (report_id, datetime.now(timezone.utc).isoformat()),
        ).fetchone()
        if not report:
            return None
        if report[0] == anonymous_id:
            raise PermissionError("Report owners cannot vote on their own report")
        cursor = conn.execute(
            """
            INSERT OR IGNORE INTO community_report_votes (report_id, anonymous_id, vote, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (report_id, anonymous_id, vote, datetime.now(timezone.utc).isoformat()),
        )
    return cursor.rowcount > 0


def add_community_reply(reply: dict[str, Any]) -> dict[str, Any]:
    with _cursor() as conn:
        exists = conn.execute("SELECT 1 FROM community_reports WHERE id=?", (reply["report_id"],)).fetchone()
        if not exists:
            raise ValueError("Report not found")
        conn.execute(
            "INSERT INTO community_report_replies (id, report_id, anonymous_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
            (reply["id"], reply["report_id"], reply["anonymous_id"], reply["message"], reply["created_at"]),
        )
    return reply


def save_scraped_readings(readings: list[dict], date_str: str, source_url: str) -> None:
    from datetime import datetime
    created_at = datetime.utcnow().isoformat()
    with _cursor() as conn:
        cursor = conn.cursor()
        for r in readings:
            cursor.execute(
                """
                INSERT INTO reservoir_readings (lake_name, date, percent_stock, content_ml, rainfall_mm_24hr, source_url, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(lake_name, date) DO UPDATE SET
                    percent_stock = excluded.percent_stock,
                    content_ml = excluded.content_ml,
                    rainfall_mm_24hr = excluded.rainfall_mm_24hr,
                    source_url = excluded.source_url,
                    created_at = excluded.created_at
                """,
                (r['lake_name'], date_str, r['percent_stock'], r['content_ml'], r['rainfall_mm_24hr'], source_url, created_at)
            )


def _saved_location_preferences(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "traffic_enabled": bool(row["traffic_enabled"]),
        "traffic_threshold": row["traffic_threshold"],
        "air_quality_enabled": bool(row["air_quality_enabled"]),
        "air_quality_threshold": row["air_quality_threshold"],
        "urbanpulse_enabled": bool(row["urbanpulse_enabled"]),
        "urbanpulse_radius_km": row["urbanpulse_radius_km"],
        "paused": bool(row["paused"]),
        "updated_at": row["preference_updated_at"],
    }


def _saved_location_public(row: sqlite3.Row) -> dict[str, Any]:
    result = {
        "id": row["id"],
        "name": row["name"],
        "latitude": row["latitude"],
        "longitude": row["longitude"],
        "description": row["description"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "unread_alert_count": row["unread_alert_count"],
    }
    if "traffic_enabled" in row.keys():
        result["preferences"] = _saved_location_preferences(row)
    if "traffic_last_value" in row.keys():
        result["latest_metrics"] = {
            "traffic": {
                "value": row["traffic_last_value"],
                "observed_at": row["traffic_last_observed_at"],
                "fetched_at": row["traffic_last_fetched_at"],
                "source": row["traffic_last_source"],
                "data_status": row["traffic_last_data_status"],
            },
            "air_quality": {
                "value": row["air_quality_last_value"],
                "observed_at": row["air_quality_last_observed_at"],
                "fetched_at": row["air_quality_last_fetched_at"],
                "source": row["air_quality_last_source"],
                "data_status": row["air_quality_last_data_status"],
            },
        }
    return result


def create_saved_location(owner_id: str, location: dict[str, Any]) -> Optional[dict[str, Any]]:
    now = datetime.now(timezone.utc).isoformat()
    with _cursor() as conn:
        conn.execute("BEGIN IMMEDIATE")
        latitude_scale = 111.0
        longitude_scale = max(0.1, 111.0 * math.cos(math.radians(location["latitude"])))
        lat_delta = 0.1 / latitude_scale
        lng_delta = 0.1 / longitude_scale
        duplicate = conn.execute(
            """
            SELECT 1 FROM saved_locations
            WHERE owner_id=?
              AND latitude BETWEEN ? AND ?
              AND longitude BETWEEN ? AND ?
              AND ((latitude-?)*111.0)*((latitude-?)*111.0)
                  + ((longitude-?)*?)*((longitude-?)*?) <= 0.01
            LIMIT 1
            """,
            (
                owner_id,
                location["latitude"] - lat_delta,
                location["latitude"] + lat_delta,
                location["longitude"] - lng_delta,
                location["longitude"] + lng_delta,
                location["latitude"],
                location["latitude"],
                location["longitude"],
                longitude_scale,
                location["longitude"],
                longitude_scale,
            ),
        ).fetchone()
        if duplicate:
            return None

        conn.execute(
            """
            INSERT INTO saved_locations
                (id, owner_id, name, latitude, longitude, description, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                location["id"], owner_id, location["name"], location["latitude"],
                location["longitude"], location.get("description"), now, now,
            ),
        )
        conn.execute(
            """
            INSERT INTO saved_location_alert_preferences
                (location_id, owner_id, created_at, updated_at)
            VALUES (?, ?, ?, ?)
            """,
            (location["id"], owner_id, now, now),
        )
        conn.execute(
            """
            INSERT INTO saved_location_alert_state
                (owner_id, location_id, alert_type, last_checked_at)
            VALUES (?, ?, 'urbanpulse', ?)
            """,
            (owner_id, location["id"], now),
        )
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            """
            SELECT l.*,
                0 AS unread_alert_count,
                p.traffic_enabled, p.traffic_threshold,
                p.air_quality_enabled, p.air_quality_threshold,
                p.urbanpulse_enabled, p.urbanpulse_radius_km, p.paused,
                p.updated_at AS preference_updated_at,
                (SELECT last_value FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_value,
                (SELECT last_observed_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_observed_at,
                (SELECT last_fetched_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_fetched_at,
                (SELECT last_source FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_source,
                (SELECT last_data_status FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_data_status,
                (SELECT last_value FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_value,
                (SELECT last_observed_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_observed_at,
                (SELECT last_fetched_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_fetched_at,
                (SELECT last_source FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_source,
                (SELECT last_data_status FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_data_status
            FROM saved_locations l
            JOIN saved_location_alert_preferences p ON p.location_id=l.id
            WHERE l.id=? AND l.owner_id=?
            """,
            (location["id"], owner_id),
        ).fetchone()
    return _saved_location_public(row)


def list_saved_locations(owner_id: str) -> list[dict[str, Any]]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """
            SELECT l.*,
                (SELECT COUNT(*) FROM personal_alert_history h
                 WHERE h.location_id=l.id AND h.owner_id=l.owner_id AND h.hidden=0 AND h.is_read=0)
                    AS unread_alert_count,
                p.traffic_enabled, p.traffic_threshold,
                p.air_quality_enabled, p.air_quality_threshold,
                p.urbanpulse_enabled, p.urbanpulse_radius_km, p.paused,
                p.updated_at AS preference_updated_at,
                (SELECT last_value FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_value,
                (SELECT last_observed_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_observed_at,
                (SELECT last_fetched_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_fetched_at,
                (SELECT last_source FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_source,
                (SELECT last_data_status FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_data_status,
                (SELECT last_value FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_value,
                (SELECT last_observed_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_observed_at,
                (SELECT last_fetched_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_fetched_at,
                (SELECT last_source FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_source,
                (SELECT last_data_status FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_data_status
            FROM saved_locations l
            JOIN saved_location_alert_preferences p ON p.location_id=l.id
            WHERE l.owner_id=?
            ORDER BY l.updated_at DESC, l.created_at DESC
            """,
            (owner_id,),
        ).fetchall()
    return [_saved_location_public(row) for row in rows]


def update_saved_location(owner_id: str, location_id: str, fields: dict[str, Any]) -> Optional[dict[str, Any]]:
    allowed = {"name", "latitude", "longitude", "description"}
    updates = {key: value for key, value in fields.items() if key in allowed}
    if not updates:
        return get_saved_location(owner_id, location_id)
    updates["updated_at"] = datetime.now(timezone.utc).isoformat()
    assignments = ", ".join(f"{key}=?" for key in updates)
    with _cursor() as conn:
        if "latitude" in updates:
            latitude = updates["latitude"]
            longitude = updates["longitude"]
            latitude_scale = 111.0
            longitude_scale = max(0.1, 111.0 * math.cos(math.radians(latitude)))
            lat_delta = 0.1 / latitude_scale
            lng_delta = 0.1 / longitude_scale
            duplicate = conn.execute(
                """
                SELECT 1 FROM saved_locations
                WHERE owner_id=? AND id != ?
                  AND latitude BETWEEN ? AND ?
                  AND longitude BETWEEN ? AND ?
                  AND ((latitude-?)*111.0)*((latitude-?)*111.0)
                      + ((longitude-?)*?)*((longitude-?)*?) <= 0.01
                LIMIT 1
                """,
                (
                    owner_id,
                    location_id,
                    latitude - lat_delta,
                    latitude + lat_delta,
                    longitude - lng_delta,
                    longitude + lng_delta,
                    latitude,
                    latitude,
                    longitude,
                    longitude_scale,
                    longitude,
                    longitude_scale,
                ),
            ).fetchone()
            if duplicate:
                return None
        conn.execute(
            f"UPDATE saved_locations SET {assignments} WHERE id=? AND owner_id=?",
            [*updates.values(), location_id, owner_id],
        )
    return get_saved_location(owner_id, location_id)


def get_saved_location(owner_id: str, location_id: str) -> Optional[dict[str, Any]]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            """
            SELECT l.*,
                (SELECT COUNT(*) FROM personal_alert_history h
                 WHERE h.location_id=l.id AND h.owner_id=l.owner_id AND h.hidden=0 AND h.is_read=0)
                    AS unread_alert_count,
                p.traffic_enabled, p.traffic_threshold,
                p.air_quality_enabled, p.air_quality_threshold,
                p.urbanpulse_enabled, p.urbanpulse_radius_km, p.paused,
                p.updated_at AS preference_updated_at,
                (SELECT last_value FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_value,
                (SELECT last_observed_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_observed_at,
                (SELECT last_fetched_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_fetched_at,
                (SELECT last_source FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_source,
                (SELECT last_data_status FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='traffic') AS traffic_last_data_status,
                (SELECT last_value FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_value,
                (SELECT last_observed_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_observed_at,
                (SELECT last_fetched_at FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_fetched_at,
                (SELECT last_source FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_source,
                (SELECT last_data_status FROM saved_location_alert_state s WHERE s.location_id=l.id AND s.alert_type='air_quality') AS air_quality_last_data_status
            FROM saved_locations l
            JOIN saved_location_alert_preferences p ON p.location_id=l.id
            WHERE l.id=? AND l.owner_id=?
            """,
            (location_id, owner_id),
        ).fetchone()
    return _saved_location_public(row) if row else None


def delete_saved_location(owner_id: str, location_id: str) -> bool:
    with _cursor() as conn:
        cursor = conn.execute(
            "DELETE FROM saved_locations WHERE id=? AND owner_id=?",
            (location_id, owner_id),
        )
    return cursor.rowcount > 0


def update_saved_location_preferences(
    owner_id: str,
    location_id: str,
    preferences: dict[str, Any],
) -> Optional[dict[str, Any]]:
    now = datetime.now(timezone.utc).isoformat()
    with _cursor() as conn:
        conn.execute("BEGIN IMMEDIATE")
        exists = conn.execute(
            "SELECT 1 FROM saved_locations WHERE id=? AND owner_id=?",
            (location_id, owner_id),
        ).fetchone()
        if not exists:
            return None
        conn.execute(
            """
            UPDATE saved_location_alert_preferences
            SET traffic_enabled=?, traffic_threshold=?,
                air_quality_enabled=?, air_quality_threshold=?,
                urbanpulse_enabled=?, urbanpulse_radius_km=?,
                paused=?, updated_at=?
            WHERE location_id=? AND owner_id=?
            """,
            (
                int(preferences["traffic_enabled"]),
                preferences["traffic_threshold"],
                int(preferences["air_quality_enabled"]),
                preferences["air_quality_threshold"],
                int(preferences["urbanpulse_enabled"]),
                preferences["urbanpulse_radius_km"],
                int(preferences["paused"]),
                now,
                location_id,
                owner_id,
            ),
        )
        if preferences["urbanpulse_enabled"]:
            conn.execute(
                """
                INSERT INTO saved_location_alert_state (owner_id, location_id, alert_type, last_checked_at)
                VALUES (?, ?, 'urbanpulse', ?)
                ON CONFLICT(owner_id, location_id, alert_type)
                DO UPDATE SET last_checked_at=COALESCE(last_checked_at, excluded.last_checked_at)
                """,
                (owner_id, location_id, now),
            )
    return get_saved_location(owner_id, location_id)


def list_personal_alert_history(
    owner_id: str,
    limit: int = 20,
    offset: int = 0,
    unread_only: bool = False,
) -> tuple[list[dict[str, Any]], int, int]:
    filters = ["h.owner_id=?", "h.hidden=0"]
    params: list[Any] = [owner_id]
    if unread_only:
        filters.append("h.is_read=0")
    where = " AND ".join(filters)
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        total, unread = conn.execute(
            """
            SELECT
                COUNT(*),
                SUM(CASE WHEN is_read=0 THEN 1 ELSE 0 END)
            FROM personal_alert_history
            WHERE owner_id=? AND hidden=0
            """,
            (owner_id,),
        ).fetchone()
        rows = conn.execute(
            f"""
            SELECT h.*, l.name AS location_name, l.latitude, l.longitude
            FROM personal_alert_history h
            JOIN saved_locations l ON l.id=h.location_id
            WHERE {where}
            ORDER BY h.created_at DESC
            LIMIT ? OFFSET ?
            """,
            [*params, max(1, min(limit, 100)), max(0, offset)],
        ).fetchall()
    return [dict(row) for row in rows], total, unread or 0


def mark_personal_alert_read(owner_id: str, alert_id: str) -> bool:
    with _cursor() as conn:
        cursor = conn.execute(
            "UPDATE personal_alert_history SET is_read=1 WHERE id=? AND owner_id=? AND hidden=0",
            (alert_id, owner_id),
        )
    return cursor.rowcount > 0


def mark_all_personal_alerts_read(owner_id: str) -> int:
    with _cursor() as conn:
        cursor = conn.execute(
            "UPDATE personal_alert_history SET is_read=1 WHERE owner_id=? AND hidden=0 AND is_read=0",
            (owner_id,),
        )
    return cursor.rowcount


def hide_personal_alert(owner_id: str, alert_id: str) -> bool:
    with _cursor() as conn:
        cursor = conn.execute(
            "UPDATE personal_alert_history SET hidden=1 WHERE id=? AND owner_id=? AND hidden=0",
            (alert_id, owner_id),
        )
    return cursor.rowcount > 0


def list_alert_evaluation_targets(
    owner_id: Optional[str] = None,
    limit: int = 20,
) -> list[dict[str, Any]]:
    owner_filter = "AND l.owner_id=?" if owner_id else ""
    params: list[Any] = [owner_id] if owner_id else []
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            f"""
            SELECT l.id, l.owner_id, l.name, l.latitude, l.longitude, l.created_at,
                p.traffic_enabled, p.traffic_threshold,
                p.air_quality_enabled, p.air_quality_threshold,
                p.urbanpulse_enabled, p.urbanpulse_radius_km, p.paused,
                l.last_evaluated_at
            FROM saved_locations l
            JOIN saved_location_alert_preferences p ON p.location_id=l.id
            WHERE p.paused=0 {owner_filter}
              AND (p.traffic_enabled=1 OR p.air_quality_enabled=1 OR p.urbanpulse_enabled=1)
            ORDER BY COALESCE(l.last_evaluated_at, '') ASC, l.updated_at ASC
            LIMIT ?
            """,
            [*params, max(1, min(limit, 100))],
        ).fetchall()
    return [dict(row) for row in rows]


def update_alert_condition(
    target: dict[str, Any],
    alert_type: str,
    value: float,
    threshold: float,
    hysteresis: float,
    source: str,
    observed_at: Optional[str],
    fetched_at: Optional[str],
    data_status: str,
    cooldown_seconds: int,
) -> bool:
    now = datetime.now(timezone.utc)
    observation_time = observed_at or now.isoformat()
    with _cursor() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            """
            SELECT condition_active, last_observed_at, last_alert_at
            FROM saved_location_alert_state
            WHERE owner_id=? AND location_id=? AND alert_type=?
            """,
            (target["owner_id"], target["id"], alert_type),
        ).fetchone()
        active = bool(row[0]) if row else False
        last_observed_at = row[1] if row else None
        last_alert_at = row[2] if row else None
        if row and last_observed_at == observation_time:
            conn.execute(
                """
                UPDATE saved_location_alert_state
                SET last_value=?, last_fetched_at=?, last_source=?, last_data_status=?
                WHERE owner_id=? AND location_id=? AND alert_type=?
                """,
                (
                    value, fetched_at, source, data_status,
                    target["owner_id"], target["id"], alert_type,
                ),
            )
            return False

        next_active = active
        should_alert = False
        if active:
            if value <= threshold - hysteresis:
                next_active = False
        elif value >= threshold:
            next_active = True
            elapsed = None
            if last_alert_at:
                try:
                    elapsed = (now - datetime.fromisoformat(last_alert_at)).total_seconds()
                except ValueError:
                    elapsed = cooldown_seconds
            should_alert = elapsed is None or elapsed >= cooldown_seconds

        alert_id = str(uuid4())
        fingerprint = hashlib.sha256(
            f"{target['owner_id']}:{target['id']}:{alert_type}:{source}:{threshold}:{observation_time}".encode()
        ).hexdigest()
        if should_alert:
            title = "High traffic congestion" if alert_type == "traffic" else "Air quality threshold exceeded"
            explanation = (
                f"{target['name']}: {value:g}% congestion crossed your {threshold:g}% threshold."
                if alert_type == "traffic"
                else f"{target['name']}: AQI {value:g} crossed your threshold of {threshold:g}."
            )
            conn.execute(
                """
                INSERT OR IGNORE INTO personal_alert_history
                    (id, owner_id, location_id, alert_type, title, explanation, measured_value,
                     trigger_condition, source, observed_at, created_at, data_status, fingerprint)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    alert_id,
                    target["owner_id"],
                    target["id"],
                    alert_type,
                    title,
                    explanation,
                    value,
                    f"value >= {threshold:g}",
                    source,
                    observation_time,
                    now.isoformat(),
                    data_status,
                    fingerprint,
                ),
            )
            should_alert = conn.execute(
                "SELECT changes()"
            ).fetchone()[0] > 0

        conn.execute(
            """
            INSERT INTO saved_location_alert_state
                (owner_id, location_id, alert_type, condition_active, last_value,
                 last_observed_at, last_fetched_at, last_source, last_data_status, last_alert_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_id, location_id, alert_type) DO UPDATE SET
                condition_active=excluded.condition_active,
                last_value=excluded.last_value,
                last_observed_at=excluded.last_observed_at,
                last_fetched_at=excluded.last_fetched_at,
                last_source=excluded.last_source,
                last_data_status=excluded.last_data_status,
                last_alert_at=COALESCE(excluded.last_alert_at, saved_location_alert_state.last_alert_at)
            """,
            (
                target["owner_id"],
                target["id"],
                alert_type,
                int(next_active),
                value,
                observation_time,
                fetched_at,
                source,
                data_status,
                now.isoformat() if should_alert else last_alert_at,
            ),
        )
    return should_alert


def list_new_urbanpulse_alert_reports(
    target: dict[str, Any],
    since: str,
    radius_km: float,
    limit: int = 50,
) -> list[dict[str, Any]]:
    latitude = target["latitude"]
    longitude = target["longitude"]
    lat_delta = radius_km / 111.0
    longitude_scale = max(0.1, abs(math.cos(math.radians(latitude))))
    lng_delta = radius_km / (111.0 * longitude_scale)
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """
            SELECT id, title, message, latitude, longitude, location_name, category, status, created_at
            FROM community_reports
            WHERE moderation_status='VISIBLE'
              AND status NOT IN ('REJECTED')
              AND anonymous_id != ?
              AND created_at > ?
              AND latitude BETWEEN ? AND ?
              AND longitude BETWEEN ? AND ?
              AND (((latitude-?)*111.0)*((latitude-?)*111.0)
                + ((longitude-?)*?)*((longitude-?)*?)) <= (?*?)
            ORDER BY created_at ASC
            LIMIT ?
            """,
            (
                target["owner_id"],
                since,
                latitude - lat_delta,
                latitude + lat_delta,
                longitude - lng_delta,
                longitude + lng_delta,
                latitude,
                latitude,
                longitude,
                111.0 * longitude_scale,
                longitude,
                111.0 * longitude_scale,
                radius_km,
                radius_km,
                max(1, min(limit, 100)),
            ),
        ).fetchall()
    return [dict(row) for row in rows]


def create_urbanpulse_personal_alert(target: dict[str, Any], report: dict[str, Any]) -> bool:
    fingerprint = f"urbanpulse:{report['id']}"
    now = datetime.now(timezone.utc).isoformat()
    report_location = report.get("location_name") or f"{report['latitude']:.5f}, {report['longitude']:.5f}"
    with _cursor() as conn:
        conn.execute(
            """
            INSERT OR IGNORE INTO personal_alert_history
                (id, owner_id, location_id, alert_type, title, explanation, measured_value,
                 trigger_condition, source, observed_at, created_at, data_status,
                 source_event_id, fingerprint)
            VALUES (?, ?, ?, 'urbanpulse', ?, ?, NULL, ?, 'UrbanPulse community reports',
                    ?, ?, 'COMMUNITY', ?, ?)
            """,
            (
                str(uuid4()),
                target["owner_id"],
                target["id"],
                f"New nearby report: {report['title']}",
                f"{report['category']} report within your {target['urbanpulse_radius_km']:g} km alert radius at {report_location}.",
                f"new report within {target['urbanpulse_radius_km']:g} km",
                report["created_at"],
                now,
                report["id"],
                fingerprint,
            ),
        )
        return conn.execute("SELECT changes()").fetchone()[0] > 0


def update_urbanpulse_alert_cursor(owner_id: str, location_id: str, checked_at: str) -> None:
    with _cursor() as conn:
        conn.execute(
            """
            INSERT INTO saved_location_alert_state
                (owner_id, location_id, alert_type, last_checked_at)
            VALUES (?, ?, 'urbanpulse', ?)
            ON CONFLICT(owner_id, location_id, alert_type)
            DO UPDATE SET last_checked_at=excluded.last_checked_at
            """,
            (owner_id, location_id, checked_at),
        )


def get_urbanpulse_alert_cursor(owner_id: str, location_id: str) -> Optional[str]:
    with _cursor() as conn:
        row = conn.execute(
            """
            SELECT last_checked_at FROM saved_location_alert_state
            WHERE owner_id=? AND location_id=? AND alert_type='urbanpulse'
            """,
            (owner_id, location_id),
        ).fetchone()
    return row[0] if row else None


def touch_alert_evaluation(owner_id: str, location_id: str, evaluated_at: str) -> None:
    with _cursor() as conn:
        conn.execute(
            "UPDATE saved_locations SET last_evaluated_at=? WHERE id=? AND owner_id=?",
            (evaluated_at, location_id, owner_id),
        )


def acquire_scheduled_job_lease(job_name: str, token: str, lease_seconds: int) -> bool:
    now = time.time()
    with _cursor() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM scheduled_job_leases WHERE lease_until <= ?", (now,))
        try:
            conn.execute(
                "INSERT INTO scheduled_job_leases (job_name, token, lease_until) VALUES (?, ?, ?)",
                (job_name, token, now + lease_seconds),
            )
            return True
        except sqlite3.IntegrityError:
            return False


def release_scheduled_job_lease(job_name: str, token: str) -> None:
    with _cursor() as conn:
        conn.execute(
            "DELETE FROM scheduled_job_leases WHERE job_name=? AND token=?",
            (job_name, token),
        )


def get_nearest_zone(lat: float, lng: float) -> Optional[dict[str, Any]]:
    with _cursor() as conn:
        row = conn.execute(
            """
            SELECT zone_name, population_density, crime_rate,
                   ((latitude - ?) * (latitude - ?) + (longitude - ?) * (longitude - ?)) as dist
            FROM mumbai_zones
            ORDER BY dist ASC
            LIMIT 1
            """,
            (lat, lat, lng, lng)
        ).fetchone()
    if not row:
        return None
    return {
        "zone_name": row[0],
        "population_density": row[1],
        "crime_rate": row[2]
    }


def get_nearest_lighting_grids(lat: float, lng: float, limit: int = 9) -> list[dict[str, Any]]:
    with _cursor() as conn:
        rows = conn.execute(
            """
            SELECT grid_id, latitude, longitude, land_use_class,
                   ((latitude - ?) * (latitude - ?) + (longitude - ?) * (longitude - ?)) as dist
            FROM lighting_grids
            ORDER BY dist ASC
            LIMIT ?
            """,
            (lat, lat, lng, lng, limit)
        ).fetchall()
    
    return [
        {"grid_id": r[0], "latitude": r[1], "longitude": r[2], "land_use_class": r[3]}
        for r in rows
    ]


def get_nearest_lake(lat: float, lng: float, max_distance: float = 0.012) -> Optional[str]:
    """Return the nearest known lake when the point is within roughly 1.2 km."""
    with _cursor() as conn:
        row = conn.execute(
            """
            SELECT lake_name,
                   ((latitude - ?) * (latitude - ?) + (longitude - ?) * (longitude - ?)) AS distance
            FROM lakes
            ORDER BY distance ASC
            LIMIT 1
            """,
            (lat, lat, lng, lng),
        ).fetchone()

    if row and row[1] <= max_distance * max_distance:
        return row[0]
    return None


def get_lake_locations() -> dict[str, tuple[float, float]]:
    with _cursor() as conn:
        rows = conn.execute("SELECT lake_name, latitude, longitude FROM lakes").fetchall()
    return {row[0]: (row[1], row[2]) for row in rows}


def get_lighting_readings(grid_id: str, days: int = 90) -> list[dict[str, Any]]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        cursor = conn.cursor()
        
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d")
        
        cursor.execute('''
        SELECT date, radiance, is_cloudy, is_seeded
        FROM lighting_readings
        WHERE grid_id = ? AND date >= ?
        ORDER BY date DESC
        ''', (grid_id, cutoff))
        
        return [dict(row) for row in cursor.fetchall()]


def save_generated_report(owner_id: str, report: dict[str, Any]) -> None:
    with _cursor() as conn:
        conn.execute(
            """
            INSERT INTO generated_reports
                (id, owner_id, title, area_summary, modules_json, report_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                report["id"],
                owner_id,
                report["title"],
                report["area_summary"],
                json.dumps(report["modules"], separators=(",", ":"), ensure_ascii=False),
                json.dumps(report, separators=(",", ":"), ensure_ascii=False),
                report["generated_at"],
            ),
        )


def list_generated_reports(owner_id: str, limit: int = 20, offset: int = 0) -> tuple[list[dict[str, Any]], int]:
    with _cursor() as conn:
        conn.row_factory = sqlite3.Row
        total = conn.execute(
            "SELECT COUNT(*) FROM generated_reports WHERE owner_id=?",
            (owner_id,),
        ).fetchone()[0]
        rows = conn.execute(
            """
            SELECT id, title, area_summary, modules_json, created_at
            FROM generated_reports
            WHERE owner_id=?
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
            """,
            (owner_id, max(1, min(limit, 100)), max(0, offset)),
        ).fetchall()
    return [
        {
            "id": row["id"],
            "title": row["title"],
            "area_summary": row["area_summary"],
            "modules": json.loads(row["modules_json"]),
            "generated_at": row["created_at"],
        }
        for row in rows
    ], total


def get_generated_report(owner_id: str, report_id: str) -> Optional[dict[str, Any]]:
    with _cursor() as conn:
        row = conn.execute(
            "SELECT report_json FROM generated_reports WHERE id=? AND owner_id=?",
            (report_id, owner_id),
        ).fetchone()
    return json.loads(row[0]) if row else None


def delete_generated_report(owner_id: str, report_id: str) -> bool:
    with _cursor() as conn:
        cursor = conn.execute(
            "DELETE FROM generated_reports WHERE id=? AND owner_id=?",
            (report_id, owner_id),
        )
    return cursor.rowcount > 0


def save_lighting_grid(grid_id: str, lat: float, lng: float, land_use_class: str) -> None:
    with _cursor() as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO lighting_grids (grid_id, latitude, longitude, land_use_class)
            VALUES (?, ?, ?, ?)
            """,
            (grid_id, lat, lng, land_use_class)
        )


def save_lighting_reading(grid_id: str, date: str, radiance: float, is_cloudy: bool, is_seeded: bool = False):
    with _cursor() as conn:
        cursor = conn.cursor()
        
        cursor.execute('''
        INSERT OR REPLACE INTO lighting_readings (grid_id, date, radiance, is_cloudy, is_seeded)
        VALUES (?, ?, ?, ?, ?)
        ''', (grid_id, date, radiance, is_cloudy, is_seeded))
