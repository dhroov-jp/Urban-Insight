"""Strict image validation, EXIF/metadata stripping, and safe re-encoding."""

from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageOps, UnidentifiedImageError

ALLOWED_MIME_TYPES = frozenset({"image/jpeg", "image/png", "image/webp"})
ALLOWED_EXTENSIONS = frozenset({".jpg", ".jpeg", ".png", ".webp"})
_FORMAT_META: dict[str, tuple[str, str]] = {
    "JPEG": ("jpg", "image/jpeg"),
    "PNG": ("png", "image/png"),
    "WEBP": ("webp", "image/webp"),
}
_DISALLOWED_SIGNATURES = (
    b"<svg",
    b"<?xml",
    b"<!doctype",
    b"<html",
    b"<script",
    b"mz",
    b"\x7felf",
)
MAX_IMAGE_PIXELS = 25_000_000


class InvalidImageError(ValueError):
    """Raised when an uploaded file is not a supported, valid image."""


class PayloadTooLargeError(ValueError):
    """Raised when an uploaded image exceeds the maximum byte limit."""


@dataclass(frozen=True)
class SanitizedImage:
    data: bytes
    extension: str
    mime_type: str
    width: int
    height: int


def sanitize_uploaded_image(
    raw_bytes: bytes,
    *,
    filename: str | None = None,
    content_type: str | None = None,
    max_bytes: int = 8 * 1024 * 1024,
) -> SanitizedImage:
    """Validate, decode, strip EXIF/metadata, and re-encode an uploaded image."""
    if not raw_bytes:
        raise InvalidImageError("The uploaded image file is empty.")
    if len(raw_bytes) > max_bytes:
        raise PayloadTooLargeError("Photo exceeds the maximum allowed size of 8 MB.")

    if filename:
        suffix = Path(filename).suffix.lower()
        if suffix and suffix not in ALLOWED_EXTENSIONS:
            raise InvalidImageError("Unsupported file extension. Only JPEG, PNG, and WebP images are allowed.")

    if content_type:
        normalized_mime = content_type.split(";", 1)[0].strip().lower()
        if normalized_mime not in ALLOWED_MIME_TYPES:
            raise InvalidImageError("Unsupported image type. Only JPEG, PNG, and WebP images are allowed.")

    head = raw_bytes[:256].lstrip().lower()
    if any(head.startswith(signature) for signature in _DISALLOWED_SIGNATURES):
        raise InvalidImageError("Unsupported or unsafe file format.")

    previous_max_pixels = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    try:
        with Image.open(BytesIO(raw_bytes)) as probe:
            image_format = (probe.format or "").upper()
            if image_format not in _FORMAT_META:
                raise InvalidImageError("Only valid JPEG, PNG, and WebP images are accepted.")
            probe.verify()

        with Image.open(BytesIO(raw_bytes)) as opened:
            image_format = (opened.format or "").upper()
            if image_format not in _FORMAT_META:
                raise InvalidImageError("Only valid JPEG, PNG, and WebP images are accepted.")
            opened.load()
            transposed = ImageOps.exif_transpose(opened)
            width, height = transposed.size
            if width <= 0 or height <= 0 or width * height > MAX_IMAGE_PIXELS:
                raise InvalidImageError("Image dimensions are invalid or too large.")

            ext, mime_type = _FORMAT_META[image_format]
            clean = _strip_and_convert(transposed, image_format)
            output = BytesIO()
            if image_format == "JPEG":
                clean.save(output, format="JPEG", quality=85, optimize=True)
            elif image_format == "PNG":
                clean.save(output, format="PNG", optimize=True)
            else:
                clean.save(output, format="WEBP", quality=85, method=4)

            encoded = output.getvalue()
            if len(encoded) > max_bytes:
                raise PayloadTooLargeError("Processed photo exceeds the maximum allowed size of 8 MB.")
            return SanitizedImage(
                data=encoded,
                extension=ext,
                mime_type=mime_type,
                width=width,
                height=height,
            )
    except (InvalidImageError, PayloadTooLargeError):
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, SyntaxError, ValueError) as exc:
        raise InvalidImageError("The uploaded file could not be decoded as a valid image.") from exc
    finally:
        Image.MAX_IMAGE_PIXELS = previous_max_pixels


def _strip_and_convert(image: Image.Image, target_format: str) -> Image.Image:
    """Create a fresh pixel buffer free of EXIF, GPS, XMP, ICC, and text chunks."""
    has_alpha = image.mode in {"RGBA", "LA"} or (image.mode == "P" and "transparency" in image.info)
    if target_format == "JPEG":
        if has_alpha:
            rgba = image.convert("RGBA")
            background = Image.new("RGB", rgba.size, (11, 16, 15))
            background.paste(rgba, mask=rgba.getchannel("A"))
            rgb = background
        else:
            rgb = image.convert("RGB")
        return Image.frombytes("RGB", rgb.size, rgb.tobytes())

    target_mode = "RGBA" if has_alpha else "RGB"
    converted = image.convert(target_mode)
    return Image.frombytes(target_mode, converted.size, converted.tobytes())
