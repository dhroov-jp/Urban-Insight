# Saved Locations and Personalized Alerts

## Architecture

Saved places and their alert history are managed by the existing React/Vite client and FastAPI API. The frontend calls the shared API base URL through `requestJson`; FastAPI persists data in the existing SQLite database. The same signed, HTTP-only `urbanpulse_identity` cookie owns a user's locations, preferences, and alerts. The cookie is pseudonymous, not authentication or proof of a real person's identity.

The interface supports explicit map-point selection, browser geolocation after the user presses **Use my location** and grants permission, and focusing a saved place on the existing Leaflet map. Selecting a location never saves it without a separate confirmation.

## Supported alert types

| Alert | Data source | Interpretation and limits |
|---|---|---|
| Traffic | TomTom Traffic Flow API through the existing urban provider service | Requires a configured provider key and fresh, non-mock response. Congestion percentage is derived from current and free-flow speeds and is labelled `ESTIMATED`. |
| Air quality | WAQI through the existing urban provider service | Requires a configured provider key and a fresh observation. Provider response is labelled `LIVE`; stale/missing observations and mock fallback responses do not trigger alerts. |
| Nearby civic reports | Persisted, visible UrbanPulse reports | Community-submitted information, not an official provider alert or verification. Alert status is `COMMUNITY`, and the source report's timestamp is shown. |

Construction activity and reservoirs do not generate saved-location alerts: the available services do not provide a suitably fresh, comparable location-level signal for this purpose.

## Preferences and evaluation

Each saved location can independently enable or pause traffic, AQI, and nearby UrbanPulse report alerts. Traffic thresholds range from 1–100% congestion, AQI thresholds from 50–500, and the community-report radius from 0.1–100 km.

The backend runs alert evaluation at `ALERT_EVALUATION_INTERVAL_MINUTES` (15 minutes by default), with bounded locations and provider concurrency. An authorized browser session can also request **Check now**, subject to the hourly API limit. Evaluation is periodic, not real-time. A SQLite lease coordinates scheduled evaluation between backend workers.

Provider readings must be non-mock and recently fetched (10-minute fetch freshness). Traffic observations are also checked for freshness; AQI observations may be up to two hours old. Threshold crossings are deduplicated by observation, traffic/AQI use hysteresis to avoid repeated threshold flapping, and cooldowns are configurable. The interface preserves source, observation time, fetch time, and status where available. Missing readings remain unavailable rather than becoming zero.

## Persistence

- `saved_locations`: owner, display name, coordinates, optional note, created/updated times, and last evaluation time.
- `saved_location_alert_preferences`: per-location alert toggles, thresholds, radius, and pause state.
- `saved_location_alert_state`: last provider values/timestamps/status and threshold/cursor state.
- `personal_alert_history`: private alert records, source/status, timestamps, read/hidden state, and deduplication fingerprint.
- `scheduled_job_leases`: short-lived lease used to prevent multiple workers evaluating the same scheduled batch.

SQLite migrations add alert provenance columns and the `COMMUNITY` alert status to existing installations. Deleting a saved location cascades to its alert history and state.

## API

All endpoints are under the existing API origin and use the signed session cookie:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/saved-locations` | List the caller's saved locations, preferences, unread counts, and latest metric metadata. |
| `POST` | `/api/saved-locations` | Create a saved location with validated coordinates. |
| `PATCH` | `/api/saved-locations/{location_id}` | Rename or edit a location. |
| `DELETE` | `/api/saved-locations/{location_id}` | Remove a location and its private alert history. |
| `PUT` | `/api/saved-locations/{location_id}/preferences` | Replace alert preferences for that location. |
| `GET` | `/api/alerts` | Return the caller's paginated alert history (`limit` ≤ 100). |
| `PATCH` | `/api/alerts/{alert_id}/read` | Mark one owned alert as read. |
| `POST` | `/api/alerts/read-all` | Mark all owned alerts as read. |
| `DELETE` | `/api/alerts/{alert_id}` | Hide one owned alert from history. |
| `POST` | `/api/alerts/evaluate` | Request a bounded manual evaluation for the caller's locations. |

Input validation rejects invalid/non-finite coordinates and out-of-range preferences. Duplicate nearby locations are rejected. Location creation, updates, preference changes, and manual evaluations have server-side rate limits. Private records are filtered by the signed owner identifier.

## Known limitations and deployment requirements

- Authentication and account recovery are not implemented. Clearing browser cookies or changing devices creates a new anonymous identity; the service cannot guarantee one person has only one identity.
- The identity signing key is process-random when `URBANPULSE_SIGNING_SECRET` is absent, so identity continuity does not survive backend restarts. Configure a stable secret (at least 32 characters in production) and HTTPS before deployment.
- The current SQLite database and rate-limit storage are local-instance resources; multi-host deployment requires shared durable storage and a distributed rate limiter.
- Scheduled evaluation uses a capped batch. Large deployments should add durable queueing/fair scheduling and operational monitoring.
- Alert availability depends on provider coverage, credentials, quotas, and freshness. No browser push notifications are sent; alerts appear in the in-app history.
- Community report alerts reflect user submissions and visibility/status in UrbanPulse; they are not official municipal confirmations.
