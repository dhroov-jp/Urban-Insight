from pathlib import Path

from ..config import settings

def save_thumbnail(aoi_hash: str, label: str, date: str, png_bytes: bytes) -> str:
    out_dir = Path(settings.THUMBNAIL_DIR)
    out_dir.mkdir(parents=True, exist_ok=True)
    filename = f"{aoi_hash}_{label}_{date}.png"
    (out_dir / filename).write_bytes(png_bytes)
    return f"/static/thumbnails/{filename}"
