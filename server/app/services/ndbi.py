from __future__ import annotations

import io
import math
from typing import Any

try:
    import numpy as np
    import rasterio
    from rasterio.features import shapes as rio_shapes
    from shapely.geometry import shape as shapely_shape, mapping as shapely_mapping
    from shapely.ops import unary_union
    _GEO_AVAILABLE = True
except Exception as _e:
    _GEO_AVAILABLE = False
    _GEO_IMPORT_ERROR = _e

from ..config import settings
from ..models import ChangeStats

def _read_bands(tiff_bytes: bytes) -> tuple[np.ndarray, np.ndarray, np.ndarray, rasterio.Affine, str]:
    if not _GEO_AVAILABLE:
        raise RuntimeError(
            "Geospatial libraries required by compute_change are not available. "
            f"Import error: {_GEO_IMPORT_ERROR}"
        )

    with rasterio.MemoryFile(tiff_bytes) as memfile:
        with memfile.open() as ds:
            ndbi = ds.read(1)
            ndvi = ds.read(2)
            data_mask = ds.read(3)
            return ndbi, ndvi, data_mask, ds.transform, ds.crs

def _pixel_area_m2(transform: rasterio.Affine, lat_deg: float) -> float:
    deg_lon = abs(transform.a)
    deg_lat = abs(transform.e)
    m_per_deg_lat = 111_320.0
    m_per_deg_lon = 111_320.0 * math.cos(math.radians(lat_deg))
    return (deg_lon * m_per_deg_lon) * (deg_lat * m_per_deg_lat)

def compute_change(
    before_tiff: bytes,
    after_tiff: bytes,
    ndbi_change_threshold: float | None = None,
) -> dict[str, Any]:
    if not _GEO_AVAILABLE:
        raise RuntimeError(
            "Required geospatial libraries (numpy, rasterio, shapely) are not installed or failed to load. "
            "Install them (conda recommended) to enable change computation. "
            f"Original error: {_GEO_IMPORT_ERROR}"
        )

    threshold = ndbi_change_threshold if ndbi_change_threshold is not None else settings.NDBI_CHANGE_THRESHOLD

    ndbi_before, ndvi_before, mask_before, transform, crs = _read_bands(before_tiff)
    ndbi_after, ndvi_after, mask_after, _, _ = _read_bands(after_tiff)

    if ndbi_before.shape != ndbi_after.shape:
        raise ValueError(
            f"Before/after raster shapes differ ({ndbi_before.shape} vs {ndbi_after.shape}); "
            "re-request with matching width/height."
        )

    valid = (mask_before > 0) & (mask_after > 0)

    ndbi_change = np.where(valid, ndbi_after - ndbi_before, np.nan)
    ndvi_change = np.where(valid, ndvi_after - ndvi_before, np.nan)

    built_up_increase = np.where(valid & (ndbi_change >= threshold), 1, 0).astype(np.uint8)

    change_pixel_count = int(built_up_increase.sum())
    valid_pixel_count = int(valid.sum())

    features = []
    if change_pixel_count > 0:
        for geom, value in rio_shapes(built_up_increase, mask=built_up_increase.astype(bool), transform=transform):
            if value != 1:
                continue
            poly = shapely_shape(geom)
            if poly.is_empty:
                continue
            features.append(poly)

    lat_center = transform.f + (ndbi_before.shape[0] / 2) * transform.e
    px_area = _pixel_area_m2(transform, lat_center)

    geojson_features = []
    total_change_area_m2 = 0.0
    for poly in features:
        area_m2 = poly.area * (111_320.0 * math.cos(math.radians(lat_center))) * 111_320.0
        if area_m2 < settings.MIN_POLYGON_AREA_M2:
            continue
        total_change_area_m2 += area_m2
        geojson_features.append(
            {
                "type": "Feature",
                "geometry": shapely_mapping(poly),
                "properties": {
                    "area_m2": round(area_m2, 1),
                },
            }
        )

    change_geojson = {"type": "FeatureCollection", "features": geojson_features}

    valid_ndbi_change = ndbi_change[valid] if valid_pixel_count else np.array([0.0])
    mean_ndbi_change = float(np.nanmean(valid_ndbi_change)) if valid_pixel_count else 0.0
    max_ndbi_change = float(np.nanmax(valid_ndbi_change)) if valid_pixel_count else 0.0

    aoi_area_m2 = valid_pixel_count * px_area
    change_area_pct = (total_change_area_m2 / aoi_area_m2 * 100) if aoi_area_m2 > 0 else 0.0

    if change_pixel_count > 0:
        corroborated = np.where(
            (built_up_increase == 1) & (ndvi_change <= -settings.NDVI_DROP_CORROBORATION), 1, 0
        ).sum()
        corroboration_ratio = float(corroborated) / change_pixel_count
    else:
        corroboration_ratio = 0.0

    coverage_component = min(change_area_pct / 15.0, 1.0)
    magnitude_component = min(max(mean_ndbi_change, 0) / 0.4, 1.0)
    score = 100 * (0.55 * coverage_component + 0.30 * magnitude_component + 0.15 * corroboration_ratio)
    score = round(min(max(score, 0.0), 100.0), 1)

    stats = ChangeStats(
        change_area_m2=round(total_change_area_m2, 1),
        change_area_pct_of_aoi=round(change_area_pct, 3),
        mean_ndbi_change=round(mean_ndbi_change, 4),
        max_ndbi_change=round(max_ndbi_change, 4),
        polygon_count=len(geojson_features),
    )

    return {
        "change_geojson": change_geojson,
        "stats": stats,
        "score": score,
    }
