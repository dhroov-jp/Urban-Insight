# Anonymous Sessions and UrbanPulse Photo Uploads

## Overview

UrbanInsight does not use user accounts, signup, login, or third-party authentication. Every website load is assigned a fresh, backend-issued anonymous session identifier, and UrbanPulse incident reports accept an optional, sanitized photo attachment.

## Anonymous session lifecycle

### Session ID generation

1. When the React application loads in the browser, it calls `POST /api/anonymous-session` with `cache: "no-store"`.
2. FastAPI generates a cryptographically random UUID v4 (`uuid.uuid4()`) as `session_id` and derives a compact display identifier `display_id` in the format `UIN-<FIRST_8_HEX_CHARS>` (for example, `UIN-7F3A9C2D`).
3. The backend stores the full UUID, `display_id`, `created_at`, `expires_at`, and `last_seen_at` in the `anonymous_sessions` SQLite table.
4. The frontend holds the session in React component state and an in-memory API-client provider only. It does **not** persist the session ID to `localStorage`, `sessionStorage`, or cookies, and does not use IP addresses or browser fingerprinting as identifiers.
5. Every full website load requests a new anonymous session ID from the backend.

### Request header and validation

- Protected write/session-scoped API requests attach the `X-UrbanInsight-Session-ID` HTTP header (never URL query parameters).
- FastAPI (`require_anonymous_session` in `server/app/security.py`) validates that the header contains a well-formed UUID, exists in `anonymous_sessions`, and has not expired.
- Missing, malformed, unknown, or expired session IDs are rejected with HTTP `401`.

### Session expiration and cleanup

- Sessions expire after `ANONYMOUS_SESSION_TTL_HOURS` (default `24` hours, configurable between `1` and `720` hours).
- Expired rows are cleaned up from `anonymous_sessions` when new sessions are issued (`DELETE FROM anonymous_sessions WHERE expires_at <= now`), or via `db.cleanup_expired_anonymous_sessions()`.
- Expired sessions cannot submit new UrbanPulse reports or mutate session-scoped saved locations/reports.

## Association with UrbanPulse reports

- When a user submits an UrbanPulse report (`POST /api/community/reports`), the backend attaches the validated `session_id` and `session_display_id` to the `community_reports` row and returns the created `report` (plus `report_id`).
- `community_reports.session_id` is stored without a cascading foreign key to `anonymous_sessions`, so reports retain their submitter session ID even after the anonymous session expires or is purged from `anonymous_sessions`.
- Public report endpoints (`GET /api/community/reports` and `GET /api/community/reports/{id}`) expose only the compact `session_display_id` (for example, `UIN-7F3A9C2D`) and never expose the full raw `session_id` UUID or internal `anonymous_id`.
- Pre-existing reports created before this feature keep `session_id = NULL`, `session_display_id = NULL`, and their original `anonymous_id`; no session IDs are fabricated for legacy rows.

## UrbanPulse photo upload flow

### Frontend form and display

- The UrbanPulse reporting form includes:
  - Incident title (3–120 characters)
  - Incident category (10 categories)
  - Incident description (10–1000 characters)
  - Incident location (current browser geolocation, map point pick, or geocoder search)
  - Incident date/time (`datetime-local` input, defaulted to current local time)
  - Optional incident photo (`JPEG`, `PNG`, or `WebP`, max `8 MB`)
- On supported mobile devices, users can pick from the device gallery or capture directly via camera (`capture="environment"`).
- Before submission, the client validates file type/extension and size, displays an image preview, allows replacing or removing the photo, and shows upload progress (`XMLHttpRequest` upload progress events) when submitting a photo.
- Report cards and the report detail view render attached photos responsively while preserving aspect ratio, expose meaningful `alt` text, and open a larger preview modal on click. Reports without photos show no broken image placeholders.

### Backend validation, sanitization, and storage

1. `POST /api/community/reports` accepts either `application/json` (no photo) or `multipart/form-data` (with optional `photo`).
2. Uploads are read in bounded chunks; files exceeding `8 MB` (`URBANPULSE_MAX_PHOTO_BYTES`) are rejected immediately with HTTP `413`.
3. `server/app/services/image_sanitizer.py` enforces:
   - Allowed MIME types: `image/jpeg`, `image/png`, `image/webp`
   - Allowed extensions: `.jpg`, `.jpeg`, `.png`, `.webp`
   - Explicit rejection of SVG, HTML, XML/script, executable headers (`MZ`, `\x7fELF`), empty files, and corrupt files
   - Pixel count limit (`25,000,000` pixels) against decompression bombs
   - Full image decoding via Pillow, EXIF orientation transposition (`ImageOps.exif_transpose`), stripping of all EXIF/GPS/XMP/ICC metadata via clean pixel-buffer copy, and re-encoding into clean JPEG, PNG, or WebP bytes.
4. `server/app/services/media_storage.py` abstracts storage behind `MediaStorage` and `LocalMediaStorage`:
   - Generates a random server-side hex UUID filename (`<32-hex>.(jpg|png|webp)`). User filenames are never used as storage paths.
   - Enforces strict regex key validation and `Path.resolve()` containment checks to block path traversal.
   - Stores only the relative `photo_media_key` and image metadata (`photo_mime_type`, `photo_width`, `photo_height`) in SQLite — never raw image bytes.
5. Uploaded photos are served strictly through `GET /api/community/reports/{report_id}/photo` with `X-Content-Type-Options: nosniff` and `Content-Disposition: inline`. The upload directory is **not** exposed via `StaticFiles`.

### Storage location and production persistence

- Default development path: `server/data/urbanpulse_media` (configurable via `MEDIA_DIR`).
- In production (`APP_ENV=production`), `MEDIA_DIR` must be an absolute path on persistent writable storage (if omitted when `DATABASE_PATH` is set, it defaults to `<DATABASE_PATH parent>/urbanpulse_media`).
- **Important:** Local filesystem storage does **not** survive container rebuilds or ephemeral host restarts unless the hosting environment mounts a persistent writable volume at `MEDIA_DIR` (and `DATABASE_PATH`). No paid external object storage (such as S3 or Supabase Storage) is connected.

## Moderation and security boundaries

- Anonymous session IDs are **visit identifiers only**, not proof of a real user's identity.
- Anonymous session IDs **cannot** grant moderator or administrator privileges.
- Official report status updates (`PATCH /api/community/reports/{report_id}/status`) fail closed with HTTP `403` for all public and anonymous callers until a separate trusted moderator authentication mechanism is configured.
- Rate limiting (`RATE_LIMIT_COMMUNITY_REPORTS_PER_HOUR`, `RATE_LIMIT_COMMUNITY_VOTES_PER_MINUTE`, `RATE_LIMIT_ANONYMOUS_SESSIONS_PER_MINUTE`, etc.) remains IP-based and process-local, so rotating anonymous session IDs does not bypass rate limits.
