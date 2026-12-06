"""Media storage abstraction with safe local filesystem implementation."""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Protocol
from uuid import uuid4

from ..config import settings

SAFE_MEDIA_KEY_RE = re.compile(r"^[a-f0-9]{32}\.(jpg|png|webp)$")


class MediaStorage(Protocol):
    def save(self, data: bytes, extension: str) -> str: ...
    def read(self, media_key: str) -> bytes | None: ...
    def delete(self, media_key: str) -> bool: ...


class LocalMediaStorage:
    """Store sanitized UrbanPulse attachments on local persistent storage."""

    def __init__(self, base_dir: str | Path) -> None:
        self.base_dir = Path(base_dir)

    def _safe_path(self, media_key: str) -> Path:
        if not SAFE_MEDIA_KEY_RE.fullmatch(media_key):
            raise ValueError("Invalid media key.")
        base = self.base_dir.resolve()
        candidate = (base / media_key).resolve()
        if candidate.parent != base or not candidate.is_relative_to(base):
            raise ValueError("Invalid media path.")
        return candidate

    def save(self, data: bytes, extension: str) -> str:
        ext = extension.lower().lstrip(".")
        if ext not in {"jpg", "png", "webp"}:
            raise ValueError("Unsupported media extension.")
        self.base_dir.mkdir(parents=True, exist_ok=True)
        media_key = f"{uuid4().hex}.{ext}"
        target = self._safe_path(media_key)
        temp_path = target.with_name(f".tmp-{uuid4().hex}")
        try:
            temp_path.write_bytes(data)
            os.replace(temp_path, target)
        finally:
            if temp_path.exists():
                temp_path.unlink(missing_ok=True)
        return media_key

    def read(self, media_key: str) -> bytes | None:
        target = self._safe_path(media_key)
        if not target.is_file():
            return None
        return target.read_bytes()

    def delete(self, media_key: str) -> bool:
        target = self._safe_path(media_key)
        if not target.is_file():
            return False
        target.unlink()
        return True


def get_media_storage() -> LocalMediaStorage:
    return LocalMediaStorage(settings.MEDIA_DIR)
