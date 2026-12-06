# Authentication and UrbanPulse Security Model

## Status

Supabase signup, login, JWT verification, and role-management UI/endpoints have been **removed** from UrbanInsight. The application now uses backend-issued anonymous visit sessions for public participation and keeps all moderator/administrator operations **disabled (fail-closed)**.

See [ANONYMOUS_SESSIONS_AND_UPLOADS.md](./ANONYMOUS_SESSIONS_AND_UPLOADS.md) for the full anonymous session lifecycle and UrbanPulse photo upload security design.

## Identity and trust boundaries

- **Anonymous visit sessions:** On every full website load, the React frontend calls `POST /api/anonymous-session` and keeps the returned UUID in memory only (no `localStorage`, no `sessionStorage`, no IP/browser fingerprinting).
- **Request header:** Relevant API requests send `X-UrbanInsight-Session-ID`. FastAPI validates that the ID is a well-formed UUID present in `anonymous_sessions` and not expired (`ANONYMOUS_SESSION_TTL_HOURS`, default 24 hours).
- **Display format:** The UI displays a compact prefix (`Anonymous ID: UIN-XXXXXXXX`), while the SQLite database retains the complete UUID on sessions and submitted UrbanPulse reports.
- **No privileged identity:** Anonymous session IDs are never treated as verified user identities and never grant moderator or administrator access.
- **Data preservation:** Existing UrbanPulse reports, status histories, saved locations, and generated report records in SQLite were preserved. Legacy reports created before anonymous session tracking retain `session_id = NULL` and their original `anonymous_id` without fabricated IDs.

## Capabilities and permissions

| Capability | Public visitor (no session) | Active anonymous session | Moderator / Admin |
|---|---:|---:|---:|
| Browse public UrbanPulse reports, photos, and status history | Yes | Yes | N/A |
| Submit UrbanPulse incidents (with optional sanitized photo) | No (`401`) | Yes | N/A |
| Support / vote / reply on other visitors' UrbanPulse reports | No (`401`) | Yes | N/A |
| Manage session-scoped saved locations, alerts, and reports | No (`401`) | Own session | N/A |
| Change official UrbanPulse report status | No (`403`) | No (`403`) | Disabled until trusted moderator auth is added |

## Photo upload security controls

- Accepted formats: JPEG, PNG, and WebP only (`<= 8 MB`).
- SVG, HTML, XML/script, executable files, corrupt payloads, and decompression bombs are rejected.
- Accepted images are decoded with Pillow, EXIF-transposed, stripped of all EXIF/GPS/metadata tags, and re-encoded before being saved under a random server-generated hex UUID filename in `MEDIA_DIR`.
- Images are served only via `GET /api/community/reports/{report_id}/photo` with `X-Content-Type-Options: nosniff`; the backend media directory is not mounted as a static directory.

## Limitations

- Because there is no account login, clearing/reloading the page assigns a new anonymous session ID; session-scoped saved locations and report history are tied to the current page session.
- Rate limits (`enforce_rate_limit` in `server/app/security.py`) are IP-based and process-local; multi-worker or multi-instance deployments require shared external rate controls.
- Official report moderation remains disabled (`403 MODERATION_DISABLED`) until a dedicated trusted moderator authentication system is added.
- Local filesystem photo storage (`MEDIA_DIR`) requires a persistent writable volume in production.
