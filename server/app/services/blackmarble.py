import logging
import os
from datetime import date, timedelta
from pathlib import Path
import random

import geopandas as gpd
import httpx
import numpy as np
from shapely.geometry import box

from .. import db
from ..config import settings

logger = logging.getLogger(__name__)

_EARTHDATA_TOKEN_URL = "https://urs.earthdata.nasa.gov/api/users/token"
_EARTHDATA_TOKENS_LIST_URL = "https://urs.earthdata.nasa.gov/api/users/tokens"


def _get_earthdata_token() -> str | None:
    token = (settings.BLACKMARBLE_TOKEN or os.getenv("BLACKMARBLE_TOKEN") or "").strip()
    if token:
        return token

    if not settings.EARTHDATA_USERNAME or not settings.EARTHDATA_PASSWORD:
        logger.warning("No Earthdata credentials configured; real Black Marble data cannot be fetched.")
        return None

    try:
        existing_response = httpx.get(
            _EARTHDATA_TOKENS_LIST_URL,
            auth=(settings.EARTHDATA_USERNAME, settings.EARTHDATA_PASSWORD),
            timeout=30,
        )
        if existing_response.status_code == 200 and existing_response.headers.get("content-type", "").startswith("application/json"):
            for item in existing_response.json():
                existing_token = (item.get("access_token") or item.get("token") or "").strip()
                if existing_token:
                    os.environ["BLACKMARBLE_TOKEN"] = existing_token
                    settings.BLACKMARBLE_TOKEN = existing_token
                    return existing_token

        response = httpx.post(
            _EARTHDATA_TOKEN_URL,
            auth=(settings.EARTHDATA_USERNAME, settings.EARTHDATA_PASSWORD),
            timeout=30,
        )
        payload = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
        token = payload.get("access_token") or payload.get("token")
        if token:
            os.environ["BLACKMARBLE_TOKEN"] = token
            settings.BLACKMARBLE_TOKEN = token
            return token

        if response.status_code == 403 and "max_token_limit" in response.text:
            logger.warning(
                "Earthdata token limit reached. Delete expired Black Marble tokens in your Earthdata profile or set BLACKMARBLE_TOKEN explicitly."
            )
        else:
            logger.warning("Earthdata token request failed status=%s", response.status_code)
    except Exception as exc:  # pragma: no cover - runtime network path
        logger.warning("Earthdata token generation failed error_type=%s", type(exc).__name__)

    return None


def _build_mumbai_bbox() -> gpd.GeoDataFrame:
    polygon = box(72.8, 18.9, 73.0, 19.3)
    return gpd.GeoDataFrame({"id": [1]}, geometry=[polygon], crs="EPSG:4326")


def _get_mumbai_grid_points() -> list[tuple[float, float]]:
    lats = [19.02, 19.08, 19.14, 19.20, 19.26]
    lngs = [72.82, 72.88, 72.94, 73.00]
    points: list[tuple[float, float]] = []
    for lat in lats:
        for lng in lngs:
            if lat > 19.18 and lng > 72.92:
                continue
            points.append((round(lat, 4), round(lng, 4)))
    return points


def _store_real_lighting_data(date_values: dict[str, dict[str, float]]) -> None:
    rows: list[tuple[str, float, float, str]] = []
    readings: list[tuple[str, str, float, bool, bool]] = []

    for lat, lng in _get_mumbai_grid_points():
        grid_id = f"g_{lat:.3f}_{lng:.3f}"
        rows.append((grid_id, float(lat), float(lng), "unknown"))
        for day_iso, values_by_grid in date_values.items():
            value = values_by_grid.get(grid_id)
            if value is not None:
                readings.append((grid_id, day_iso, float(value), False, False))

    with db._cursor() as conn:
        conn.executemany(
            """
            INSERT INTO lighting_grids (grid_id, latitude, longitude, land_use_class)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(grid_id) DO UPDATE SET
                latitude=excluded.latitude,
                longitude=excluded.longitude,
                land_use_class=excluded.land_use_class
            """,
            rows,
        )
        if readings:
            conn.executemany(
                """
                INSERT OR REPLACE INTO lighting_readings
                (grid_id, date, radiance, is_cloudy, is_seeded)
                VALUES (?, ?, ?, ?, ?)
                """,
                readings,
            )


def _fetch_real_lighting_values() -> dict[str, dict[str, float]]:
    token = _get_earthdata_token()
    if not token:
        return {}

    try:
        from blackmarble import BlackMarble, Product

        bm = BlackMarble(
            token=token,
            output_directory=Path(__file__).resolve().parents[1] / "data" / "blackmarble",
            output_skip_if_exists=True,
        )

        lookback_days = 90
        end_date = date.today()
        dates = [end_date - timedelta(days=i) for i in range(lookback_days)]

        ds = bm.raster(
            gdf=_build_mumbai_bbox(),
            product_id=Product.VNP46A2,
            date_range=dates,
            variable="DNB_BRDF-Corrected_NTL",
        )

        if not ds.data_vars:
            raise ValueError("Black Marble raster returned no usable data variables.")

        var_name = next(iter(ds.data_vars))
        data = ds[var_name]
        if "x" not in data.coords or "y" not in data.coords:
            raise ValueError("Black Marble raster has no geographic x/y coordinates.")

        values_by_date: dict[str, dict[str, float]] = {}
        for time_value in ds["time"].values:
            day = str(time_value)[:10]
            day_data = data.sel(time=time_value)
            x_coords = np.asarray(day_data.coords["x"].values)
            y_coords = np.asarray(day_data.coords["y"].values)
            values_by_grid: dict[str, float] = {}
            for lat, lng in _get_mumbai_grid_points():
                if not (x_coords.min() <= lng <= x_coords.max() and y_coords.min() <= lat <= y_coords.max()):
                    continue
                value = float(day_data.sel(x=lng, y=lat, method="nearest").values)
                if np.isfinite(value):
                    values_by_grid[f"g_{lat:.3f}_{lng:.3f}"] = value
            if values_by_grid:
                values_by_date[day] = values_by_grid

        if not values_by_date:
            raise ValueError("Black Marble returned no valid grid radiance values for the requested Mumbai window.")

        return values_by_date
    except Exception as exc:
        logger.warning("Real Black Marble fetch failed error_type=%s", type(exc).__name__)
        return {}


async def fetch_and_process_latest_lighting():
    """
    Attempts a real NASA Black Marble fetch using Earthdata credentials. Seeded
    data is retained as demo-only data when real observations are unavailable.
    """
    logger.info("Starting nightly Black Marble (VNP46A2) fetch...")

    today = date.today()
    latest_pass_date = (today - timedelta(days=1)).isoformat()

    if not _get_earthdata_token():
        logger.warning("No Earthdata token available; using seeded demo lighting data.")
        _seed_mock_grids_if_empty(latest_pass_date)
        return

    real_values = _fetch_real_lighting_values()
    if real_values:
        logger.info("Real Black Marble grid observations fetched for %s dates.", len(real_values))
        _store_real_lighting_data(real_values)
        return

    logger.warning("Real Black Marble fetch unavailable; retaining or seeding demo grids.")
    _seed_mock_grids_if_empty(latest_pass_date)

def _seed_mock_grids_if_empty(date_str: str, replace_seeded: bool = False):
    logger.info("Seeding mock lighting grids across Mumbai bounding box...")
    
    import numpy as np
    lats = np.arange(18.9, 19.3, 0.02)
    lngs = np.arange(72.8, 73.0, 0.02)
    
    grid_rows = []
    reading_rows = []
    
    current_date = date.fromisoformat(date_str)
    
    for lat_idx, lat in enumerate(lats):
        for lng_idx, lng in enumerate(lngs):
            grid_id = f"g_{lat:.3f}_{lng:.3f}"
            
            # Natural areas (SGNP in north, some coastal water)
            if lat > 19.18 and lng > 72.88:
                lu = "natural"
            elif lng < 72.82:
                lu = "natural" # water
            else:
                lu = "residential" if (lat_idx + lng_idx) % 2 == 0 else "road"
                
            grid_rows.append((grid_id, float(lat), float(lng), lu))
            
            base = 2.0 if lu == "natural" else 25.0 if lu == "residential" else 35.0
            
            cell_bucket = (lat_idx * 7 + lng_idx * 13) % 10
            is_chronic = lu != "natural" and cell_bucket in {1, 6}
            is_dimmer = lu != "natural" and cell_bucket in {3, 8, 9}
            
            for i in range(90):
                d = (current_date - timedelta(days=i)).isoformat()
                is_cloudy = random.random() < 0.12
                
                rad = base + random.uniform(-2.5, 2.5)
                if i < 2 and is_dimmer:
                    rad = base * random.uniform(0.76, 0.86)
                if i < 6 and is_chronic:
                    rad = base * random.uniform(0.55, 0.72)
                    
                # is_seeded = True
                reading_rows.append((grid_id, d, max(0.1, rad), is_cloudy, True))
                
    # Batch insert
    with db._cursor() as conn:
        conn.executemany(
            "INSERT OR IGNORE INTO lighting_grids (grid_id, latitude, longitude, land_use_class) VALUES (?, ?, ?, ?)",
            grid_rows
        )
        if replace_seeded:
            conn.execute("DELETE FROM lighting_readings WHERE is_seeded = 1")
            conn.executemany(
                "INSERT OR REPLACE INTO lighting_readings (grid_id, date, radiance, is_cloudy, is_seeded) VALUES (?, ?, ?, ?, ?)",
                reading_rows
            )
        else:
            conn.executemany(
                "INSERT OR IGNORE INTO lighting_readings (grid_id, date, radiance, is_cloudy, is_seeded) VALUES (?, ?, ?, ?, ?)",
                reading_rows
            )
    logger.info("Mock lighting grids seeded.")
