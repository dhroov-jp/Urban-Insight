# Reports & Analytics

Reports are private, generated snapshots of existing UrbanInsight data services. They are analytical summaries, not official government documents, and do not claim trends where comparable historical observations are unavailable.

## Architecture

- The React interface is [ReportsPanel](./src/components/ReportsPanel.tsx), mounted in the existing dashboard and integrated with its existing Leaflet map and Regional Matrix areas.
- The frontend uses [reportsApi](./src/lib/reportsApi.ts) and the shared API client configuration.
- FastAPI routes are in `server/app/routers/reports.py`; data collection and PDF rendering are in `server/app/services/report_builder.py`.
- Report JSON snapshots are persisted in the existing SQLite database. PDFs are generated on demand from the stored snapshot and are not persisted.
- Ownership uses the existing signed, anonymous `urbanpulse_identity` cookie. It is a pseudonymous browser identity, not verified account authentication.

## Configuration and supported data

Each report accepts a title, optional context, one to five areas, and one or more modules. Areas may be selected Regional Matrix points/polygons or explicitly selected map points. Polygon provider measurements are point samples at the selected polygon centroid when the existing service only supports point queries; they are not area-wide averages. Construction monitoring requires the actual selected polygon.

| Module | Actual source and status behavior | Scope and limitations |
|---|---|---|
| Regional Matrix | Existing TomTom Traffic Flow and WAQI services. Traffic is `ESTIMATED` when derived from real speed values and `DEMO` for mocked values. AQI is `LIVE` only for valid provider results and `DEMO` for mocked values. | Point samples; live results depend on backend credentials and provider availability. |
| Population density | Existing seeded Mumbai zone reference table; `DEMO`. | Nearest seeded zone; not an external population observation. |
| Crime indicators | Existing seeded Mumbai zone reference table; `DEMO`. | Nearest seeded zone; not an authoritative crime-data provider. |
| Nighttime lighting | Existing nearest stored VIIRS grid sample; `CACHED`, `DEMO`, or `UNAVAILABLE` according to the response. | Stored grid reading, not a fresh per-point satellite observation; the service's reported date is retained. |
| Construction monitoring | Existing Copernicus Sentinel-2 change-analysis service; `LIVE`, `CACHED`, or `UNAVAILABLE` according to the service response. | Requires an explicit polygon and configured provider access. A point is never expanded into an invented polygon. |
| Reservoir indicators | Existing BMC reservoir snapshot service; `LIVE`, `CACHED`, or `UNAVAILABLE`. | Mumbai-wide and displayed separately from selected area metrics. No seeded history is used to imply current status. |
| UrbanPulse | Persisted community-submitted reports; labeled as community data. | Nearby reports within 10 km of selected area points. User submissions and support counts are not official verification. |

Unavailable observations have a null value, not zero. Each metric records its name, unit, source, status, observation/fetch times when available, geographic scope, methodology, and limitations. A report uses latest available observations and does not synthesize a historical series.

## Report lifecycle and endpoints

1. Select areas and modules in the Reports panel, or explicitly choose a map point.
2. Generate a report preview. The backend validates configuration, gathers the current service responses, stores the returned snapshot in SQLite, and returns it.
3. Open or delete a saved report from private report history.
4. Download a PDF generated from that stored snapshot.

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/reports` | Validate and create a report snapshot. Limited to five creations per hour per client address by default. |
| `GET` | `/api/reports?limit=20&offset=0` | List the caller's own paginated report history. |
| `GET` | `/api/reports/{report_id}` | Retrieve a caller-owned report snapshot. |
| `DELETE` | `/api/reports/{report_id}` | Delete a caller-owned report. |
| `GET` | `/api/reports/{report_id}/pdf` | Generate a PDF for a caller-owned report. |

Creation input is bounded to five areas, seven known modules, title/context length limits, valid coordinates, unique area identifiers/locations, and a validated polygon boundary where requested. API errors use safe client-facing messages; internal errors are logged without returning exception details.

## Persistence, privacy, and limitations

SQLite stores report metadata and the JSON snapshot in `generated_reports`, indexed by owner and creation time. The PDF is regenerated from the snapshot, so external data is not re-fetched during download. The history endpoints filter by the signed anonymous owner identity and do not return that identity in public report data.

The anonymous identity is not authentication: clearing cookies creates a different owner, and without a stable `URBANPULSE_SIGNING_SECRET` the signed identity does not survive backend restarts. The current rate limiter is process-local, as are other existing API limits; deployments with multiple workers need a shared rate-limit store. No moderator workflow, account login, external sharing link, map-image export, arbitrary historical-period selector, or verified municipal report status is included.

## Verification

Automated coverage includes report input validation, persisted private history, status/source labeling for seeded values, owner isolation, PDF response generation, creation rate limiting, frontend draft validation, API success/error handling, date formatting, and PDF download errors. Tests mock data providers and do not require live credentials.
