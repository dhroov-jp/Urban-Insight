# UrbanInsight Pre-Upgrade Audit

**Audit date:** 2026-12-02  
**Scope:** Current local `main` working tree, including its existing uncommitted changes. This audit makes no application-code changes. The provider settings in the local backend environment were checked for presence only; no live provider calls were made.

## Executive summary

The project is a Vite/React map application with a separate FastAPI backend. Several substantial modules are wired end-to-end, but the Regional Matrix and its “AI” panels are still demo-driven, and some data presented by the lighting, population/crime, and reservoir modules is seeded or synthetic. A visible “Live” label is not sufficient evidence that the displayed matrix data is live.

Highest-priority findings:

1. **The Regional Matrix is not a live-data map.** Its map and regional cards use hardcoded `INITIAL_DATA`; traffic/AQI/static backend results are requested for a clicked location and populate detail cards only. The matrix's live badge, insight text, and executive report are not backed by a live-data status or AI request.
2. **Nighttime Lighting results are not reliable measurements.** The server can fetch NASA data, but the real fetch averages the whole Mumbai area and copies the same values to every grid. The endpoint then overwrites the reading/classification using a coordinate hash. It also falls back to seeded data; no Overpass/OSM integration exists in the implementation.
3. **Split-host deployment is not wired consistently.** Only the construction client uses `VITE_API_BASE_URL`; other clients use relative `/api` paths, while lighting hardcodes `http://localhost:8000`. Vite's proxy is development-only, and backend CORS defaults to localhost.
4. **There is a latent frontend-key exposure path.** A populated key is present in ignored `.env.local`, and Vite defines it as a client-side compile-time constant. The current source does not reference that constant and the audited production bundle did not contain the local value, but any client-side use would expose it. The Anthropic helper also sends a caller-supplied key directly from the browser if invoked.

## Current architecture

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS, Motion, Leaflet/react-leaflet, Leaflet heatmaps, and Recharts. The main view/state orchestration is in [src/App.tsx](./src/App.tsx); layer metadata and demo point sets are in [src/types.ts](./src/types.ts).
- **Backend:** A separate FastAPI service in `server/`, with routers for construction, reservoirs, urban APIs, lighting, travel, and community reports. It uses SQLite and local files for caches, snapshots, report storage, and thumbnails. Startup schedules reservoir and lighting jobs.
- **External data paths:** TomTom traffic, WAQI AQI, Google Routes, Copernicus Sentinel Hub, NASA Black Marble, and BMC reservoir reports are called from the backend. UrbanPulse reports are community-submitted records in SQLite, not an external authoritative data source.
- **Local configuration:** `server/.env` exists and the presence check found non-empty settings for the required provider credential groups. This does not verify that credentials are valid, authorized, within quota, or reachable. The frontend `.env.local` is ignored by Git.
- **Documentation drift:** [ARCHITECTURE.md](./ARCHITECTURE.md) describes React 18 and a future Node/Express backend, while the actual project is React 19 plus FastAPI. [IMPLEMENTATION_GUIDE.md](./IMPLEMENTATION_GUIDE.md) describes a Claude integration and 60-second refresh as if they are implemented; current code instead uses static insight text and has no such urban-data refresh loop. README reservoir cache behavior also differs from the current failure path described below.

## Feature status

Status distinguishes a present UI/code path from verified real data. “Cached” refers to explicit time-based/result caching, not merely data stored in SQLite.

| Module | Implementation | Data source, cache, credentials, and backend |
|---|---|---|
| **Regional Matrix** | **Partially implemented** | Matrix/map data is **sample/demo data** from `INITIAL_DATA`; no live API feeds the matrix and it has no data cache. The traffic/AQI/static detail cards use backend requests after a map click. The “Live” badge is unconditional. No credentials/backend are needed to render the matrix itself. |
| **Traffic Congestion** | **Partially implemented** | **Real external data** via TomTom when configured; without a key, the endpoint returns deterministic **mock/demo data**. Frontend caches clicked-coordinate responses for 60 seconds; there is no corresponding traffic response cache on the backend. Requires FastAPI and a TomTom key for real readings. The UI does not display the response's `is_mock` flag. |
| **Air Quality** | **Partially implemented** | **Real external data** via WAQI when configured; otherwise deterministic **mock/demo data** is returned as `status: ok`. Frontend cache is 60 seconds for clicked coordinates. Requires FastAPI and a WAQI key for real readings. The UI does not display `is_mock`. |
| **Population Density** | **Partially implemented** | Click inspector reads a fixed SQLite zone table seeded in [server/app/db.py](./server/app/db.py); the map/matrix uses sample points. This is neither a live external source nor a time-based cache. Values are labelled as 2020 estimates. Requires the backend, but no external credentials. |
| **Crime Hotspots** | **Partially implemented** | Click inspector uses the same fixed SQLite zone table (crime rates labelled 2025); the matrix uses sample points. No live crime feed or time-based cache is implemented. Requires the backend, but no external credentials. |
| **Construction Monitoring** | **Fully implemented** (conditional on setup) | UI AOI drawing, API, Sentinel-2 scene search, NDBI processing, GeoJSON display, thumbnails, and SQLite result caching are present. Uses **real external data** when the Copernicus credentials work; cached results expire after 24 hours. Requires FastAPI and `SH_CLIENT_ID`/`SH_CLIENT_SECRET`. Without valid credentials, the backend returns an explicit auth error. |
| **Nighttime Lighting** | **Partially implemented** | NASA Black Marble fetch and SQLite history exist, but the system also uses seeded **demo data** and the current classification logic modifies readings using a location hash. Real-fetch values are area-averaged and copied to every grid. Requires FastAPI and Earthdata credentials for attempted real ingestion; SQLite is history storage, not a time-based response cache. The advertised OSM/Overpass land-use masking is **not implemented**. |
| **Travel Planner** | **Fully implemented** (conditional on setup) | UI and FastAPI prediction flow call Google Routes; strategic/refinement requests are capped (default 25) and responses use a process-local 300-second cache. Requires backend and a Google Routes API key in live mode. Demo mode is supported and explicitly labelled; live mode reports unavailable rather than fabricating a route when the key/provider is absent. |
| **Reservoirs** | **Partially implemented** | Current readings attempt BMC scraping (with a fallback source) and write a normalized JSON snapshot. The history and overflow tables are seeded with hardcoded/demo values, including a fixed historical generation date. The backend has cache-related code, but when configured sources fail it returns `unavailable` with no readings instead of serving the last snapshot; this conflicts with the README promise. Requires FastAPI; no provider credentials are configured by the documented setup. |
| **UrbanPulse** | **Partially implemented** | Public report feed, submission, and voting persist to SQLite; reports expire after 24 hours and remain unverified until confirmations. This is community-supplied data, not official/live sensor data, and there is no response cache. Requires FastAPI but no external credentials. A reply endpoint exists on the backend, but the frontend has no reply flow. |

**Not implemented:** None of the ten named modules is wholly absent. However, the live-data Regional Matrix, real AI-generated insight/report workflow, lighting OSM masking, and UrbanPulse reply UI are not implemented as described or implied by the product/docs.

## Critical bugs and technical risks

### Critical / high priority

- **Misleading matrix and analytics:** The map heatmap and Regional Matrix render `INITIAL_DATA`, not the live endpoint results. The screen presents an unconditional “Live” badge. Insight copy is hardcoded in `App.tsx`, and the executive report is a fixed template with sample metrics; neither calls the imported AI API functions. The unused CSV parsing handler has no visible upload control, so users cannot replace the sample points through the current UI.
- **Lighting classifications can be fabricated:** `server/app/routers/lighting.py` derives “Normally lit”, “Dimmer than usual”, or “Chronically under-lit” from a hash of the clicked coordinates and replaces radiance values, even after obtaining readings. `server/app/services/blackmarble.py` computes one average per date over the Mumbai bounding box and writes it to all grid points. The resulting location-level comparisons should not be treated as satellite-derived measurements.
- **Production API routing is inconsistent:** `src/lib/lightingApi.ts` hardcodes localhost. Urban, reservoir, travel, and UrbanPulse clients use relative `/api` paths; only construction uses `VITE_API_BASE_URL`. In production, the Vite dev proxy does not run, and the backend's default CORS origins are localhost-only. A separately hosted frontend/backend will fail for several modules unless routing and CORS are configured consistently.
- **Local key handling is unsafe by design:** `.env.local` is ignored, but `vite.config.ts` maps `GEMINI_API_KEY` to a client-side `process.env` define. It was **not present in the audited production bundle**, and no current `src/` call references it; this is a latent exposure path rather than a confirmed leak in that bundle. `src/lib/api.ts` also contains browser-side Anthropic requests with an `x-api-key` header if those helpers are activated. Keep provider secrets server-side; rotate any key that has already been published or exposed.

### Data reliability and correctness

- Traffic and AQI fallback readings are returned with `status: ok`; the UI does not expose `is_mock`, so users can mistake mock values for real readings when configuration is absent or invalid.
- The Regional Matrix's population samples are tiny relative to the advertised `persons/km²` scale. Its fixed charts/insights and executive report do not update from backend readings or reflect a data timestamp.
- Population/crime lookup always chooses the nearest seeded zone, even for coordinates far outside that zone or Mumbai. Distance is calculated from raw latitude/longitude degree deltas; the response has no maximum-distance guard.
- Reservoir history/overflow events are seeded rather than sourced from the current scraper. The seed code fixes its generated “today” to 2026-08-12. For a live source outage, the current `get_latest_reservoir_snapshot()` path discards cached readings and marks the result unavailable, despite documentation describing a cached snapshot fallback.
- UrbanPulse has no authentication or rate limiting, and the anonymous identifier is caller-controlled. Reports are labelled unverified, which is appropriate, but unauthenticated public writes and votes remain vulnerable to spam or vote manipulation.

### API errors, loading, and request behavior

- Loading and error states exist for most module requests, including travel and the map inspector. The main gap is not a total absence of error UI; it is missing provenance/status disclosure (especially mock vs. real data) and absent network status on the hardcoded Regional Matrix.
- Every map click starts three backend requests (traffic, AQI, static layers). There is a 60-second browser cache, but these requests are not cancelled or guarded against stale responses. A slow response for an earlier click can overwrite the currently selected location's details.
- Reservoir polling in the UI is every 30 minutes, but each `/current` request invokes the external scrape path; concurrent users or multiple app instances can repeat provider requests. The scheduler also runs periodic jobs. Travel is better bounded by its request budget, but its cache is process-local and is not shared across workers.
- Map cleanup is generally sound: the heatmap and construction GeoJSON layers remove themselves, and the AOI component removes event listeners and its feature group. The AOI draw control is not explicitly removed in that component's unmount cleanup (low-risk while its parent map is also being unmounted).

### Performance and deployment

- Production build succeeds, but Vite reports a **1,096.22 kB main JavaScript chunk** (320.83 kB gzip), above its 500 kB warning threshold. There is no route-level code splitting.
- No test files or test runner are present in the project inventory. `npm run lint` is only `tsc --noEmit`; it is not a linter or test suite.
- Backend persistence uses local SQLite/files (`server/data`), which requires persistent storage in deployment and does not provide shared state across replicas. No production deployment manifest or persistent-volume instructions were found.
- `npm run clean` uses `rm -rf`, which is not a portable Windows script.
- `server/.env.example` documents the external credentials and the current local `server/.env` has the required credential groups populated, but this audit did not validate provider responses, quotas, database freshness, or deployed CORS behavior.

## Validation performed

- `npm run lint` — passed (`tsc --noEmit`).
- `npm run build` — passed; emitted the large-chunk warning above.
- No automated unit/integration tests were found or run.
- No live API calls were made; credential presence is not proof of provider health.

## Recommended upgrade sequence

1. **Make provenance truthful first:** remove or accurately label the Regional Matrix demo values, fixed AI text, mock fallback responses, and “Live” indicators; show source, timestamp, and mock/live/cached status at the point of use.
2. **Correct lighting data semantics:** stop hash-based result overrides, preserve seeded-vs-real distinctions end-to-end, use spatially resolved satellite data, and either implement the documented OSM mask or remove that claim.
3. **Unify runtime API configuration:** give every frontend API client the same configurable backend base URL, keep development proxy behavior separate from production, and set deployment CORS origins explicitly.
4. **Harden request and cache behavior:** cancel/ignore stale map-click requests, expose per-source errors and freshness, and make reservoir scrape/cache policy explicit and bounded server-side.
5. **Replace or clearly isolate static datasets:** source/version population and crime data, constrain nearest-zone results geographically, and distinguish reservoir historical/demo records from scraped observations.
6. **Protect public and provider-facing services:** keep all credentials server-side, add rate limits/abuse controls for UrbanPulse writes and votes, and monitor external API failures/quota.
7. **Add regression coverage and optimize delivery:** test each API mode (live, missing credential, provider error, cached, demo), add frontend/backend integration tests, then split the large frontend bundle without changing the existing visual identity.

## Testing update — Prompt 4

The project now retains its existing lightweight test runners: Node's built-in test runner via `tsx --test` for frontend logic, and Python `unittest` with FastAPI `TestClient` for backend behavior. No framework replacement or UI redesign was introduced.

- Frontend tests cover shared API URL/request-key behavior, successful and invalid JSON responses, safe HTTP errors, timeouts, cancellation, concurrent request deduplication, stale map-selection guards, and DEMO/SOURCE/CACHED/NO DATA status-label mapping.
- Backend tests use reusable deterministic fixtures and mocked HTTP clients to cover provider success, missing-credential demo responses, provider timeouts/invalid payloads, validation and security controls, reservoir last-known-good snapshot preservation and scrape deduplication, and travel cache/quota behavior.
- `.github/workflows/ci.yml` runs frontend type-check/tests/build and backend tests for pushes and pull requests targeting `main`.
- See [TESTING.md](./TESTING.md) for local commands and CI details.

Remaining gaps: the frontend suite does not mount the full React application or run browser-based navigation/map lifecycle tests; visual loading/error states and Leaflet overlay cleanup still need manual or future browser-level verification. The existing production bundle-size warning also remains outside this testing phase.

## UrbanPulse implementation update — Prompt 5

UrbanPulse now extends the existing React/Leaflet, FastAPI, and SQLite architecture:

- Added a structured ten-category report form with required title, category, description, and explicitly selected location (map point, browser geolocation, or the existing geocoder). The server creates timestamps and initial `SUBMITTED` status; failed submissions do not show success.
- Added searchable, filterable, sortable, paginated feed and report-detail/status-history views, persisted support counts, nearby filtering, and category-colored map markers with zoom-based clustering in the existing map.
- Extended SQLite with title/update fields, support and status-history tables, location/feed indexes, foreign-key enforcement, coordinate triggers, and a migration for existing reports. Existing local storage remains the persistence layer.
- Added paginated/search/status/category/bounds/nearby API filters, report/detail/history/support endpoints, duplicate detection within a transaction, and guarded status transitions.
- Public callers cannot set report status. Since the project has no authentication system, the moderator-only status endpoint fails closed unless trusted server middleware supplies a moderator/admin principal. This is a deployment prerequisite, not a simulated admin feature.
- Added tests for report validation/persistence, feed filters and pagination, duplicates, support ownership and repeat attempts, rate limits, public moderation denial, status history/transitions, frontend draft validation, API success/failure, support calls, and filter/date behavior.
- See [URBANPULSE.md](./URBANPULSE.md) for endpoints, schema, rate limits, identity limitations, moderation requirements, and deployment notes.

Remaining limitations: no authentication or usable moderator identity is configured; anonymous-cookie identities are not strong identity proof; the current SQLite and rate-limit stores are local-instance scoped; frontend component-level/browser interaction tests remain limited to the existing native Node test setup; photos are not implemented. Report markers are limited to loaded pages, with backend bounding-box filters available for viewport queries.

## Prompt 6 — Regional Matrix area comparison

- Replaced the sample-value Regional Matrix cards with an area comparison panel using the existing React/Leaflet map, shared API client, Nominatim geocoder, and existing FastAPI endpoints.
- Added map-point selection, place search, Leaflet Draw polygon/rectangle selection, editable names, add/remove/clear actions, polygon boundaries, and a five-area limit. Polygon inputs are checked for coordinate validity, a 100-coordinate limit, and a 400 km² maximum.
- Disabled Leaflet Draw's optional on-map area tooltip in the two AOI drawing controls: the installed Leaflet Draw 1.0.4 bundle references an undeclared `type` variable in its `readableArea` helper, which throws during drawing. Shape selection remains functional.
- Comparison uses only existing point services for TomTom traffic, WAQI AQI, and NASA VIIRS lighting. Polygon values explicitly sample the centroid and are not represented as area averages.
- Traffic is labelled `ESTIMATED` because its congestion percentage is derived from provider speed inputs; provider fallbacks are `DEMO`. AQI provider readings are `LIVE`; deterministic fallbacks are `DEMO`. Stored VIIRS readings are `CACHED`; seeded readings are `DEMO`. Missing or invalid responses are `UNAVAILABLE`, never zero.
- Added a session cache for successful traffic/AQI results with a 60-second lifetime, visible cache age and original fetch time. Requests are cancelled when area coordinates or selected metrics change. Compatible charts are limited to matching units and explicitly bounded time windows; demo, unavailable, stale, and unit-undefined lighting values are not charted.
- Population/crime values from seeded `mumbai_zones` and all `INITIAL_DATA` heatmap points are documented as demo-only and excluded from comparisons. No new backend endpoint or persistence model was needed; existing provider services and request controls are reused.
- Added `REGIONAL_MATRIX.md` with source coverage, units, status behavior, time/area limitations, and the map/demo data mapping. Added deterministic frontend tests for area validation, statuses, unavailable values, cache behavior, and comparison compatibility. Existing backend provider tests cover successful, demo, timeout, and invalid provider responses.

Remaining limitations: no saved/predefined area feature exists; polygon values use one centroid sample because provider services are point-based; no authoritative comparable population/crime source is connected; lighting's unit and provider-ingestion timestamp are not exposed; and traffic/AQI remain demo-only when their backend credentials are absent. No live provider request is made by the automated tests.

## Prompt 7 — Saved Locations and personalized alerts

- Added persistent, owner-scoped saved locations and per-location preferences using the existing FastAPI/SQLite database and signed anonymous session. The existing Leaflet map supports explicit point selection and map focus; browser location is only read after the user explicitly requests it and accepts the browser permission prompt.
- Added private in-app alert history with pagination, read/unread state, removal, and a user-triggered bounded evaluation. The frontend labels provider freshness/status and source; no alert is shown as successful when the API request fails.
- Scheduled evaluation uses the existing traffic/AQI provider functions plus visible UrbanPulse reports. Mock or stale provider readings are suppressed; traffic is labelled `ESTIMATED`, real WAQI observations `LIVE`, and persisted community reports `COMMUNITY` rather than implying they are cached/live provider readings.
- Added threshold preferences, hysteresis, cooldown, observation deduplication, bounded provider concurrency, a SQLite scheduled-job lease, rate limits, ownership checks, input constraints, and migrations for existing SQLite alert-state/history schemas.
- Added frontend API validation/date tests and backend coverage for persistence, duplicate locations, preferences, anonymous ownership isolation, alert history operations, mock/stale suppression, hysteresis, schema migration, and scheduler leases.
- See [SAVED_LOCATIONS_ALERTS.md](./SAVED_LOCATIONS_ALERTS.md) for table/API details, source semantics, operational limits, and deployment requirements.

Remaining limitations: anonymous cookie identity is pseudonymous rather than verified authentication and can be lost when cookies are cleared; a stable `URBANPULSE_SIGNING_SECRET` is required for continuity across restarts. Alert checks are periodic (15 minutes by default), not real-time, and depend on configured provider credentials. Construction/reservoir alerts and browser push notifications are not implemented. SQLite and the in-memory rate limiter remain single-instance resources.

## Prompt 8 — Reports & Analytics

- Replaced the accessible sample executive-report flow with a Reports & Analytics panel backed by FastAPI and the existing SQLite database. Users can select Regional Matrix points/polygons or explicitly pick a map point, choose supported modules, preview a generated snapshot, revisit/delete private history, and download a generated PDF.
- Added owner-scoped create/list/read/delete/PDF routes, input validation, bounded pagination and area/module counts, polygon validation, and report creation rate limiting. Stored JSON snapshots preserve the actual source/status/timestamp/scope for each returned value; PDF downloads render that stored snapshot without refetching providers.
- Report statuses distinguish real provider readings, derived traffic values, stored data, seeded demo values, and missing observations. Population/crime stay `DEMO`; missing readings remain `UNAVAILABLE`, not zero. Reservoirs remain Mumbai-wide; community submissions are not described as official verification. No synthetic time series or fake sharing links are produced.
- Added [REPORTS_ANALYTICS.md](./REPORTS_ANALYTICS.md), frontend API tests, and backend coverage for validation, persistence, pagination, owner isolation, PDF output, and rate limiting.

Remaining limitations: the report owner key is an anonymous signed browser identity, not authenticated user identity; clearing cookies can lose history, and the signing secret must remain stable across restarts. Rate limiting is process-local, provider freshness and availability depend on the existing services, polygons use centroid samples where only point services exist, and PDF map-image export is unavailable. No historical period selector, official document workflow, or sharing endpoint is implemented.

## Prompt 9 — Production deployment preparation

- Audited the React/Vite static build, FastAPI entry point, API base URL, environment templates, dependency manifests, SQLite persistence, CORS, provider credentials, scheduler, and existing GitHub Actions workflow. No hosting-provider configuration or deployment workflow existed.
- Added production environment validation for HTTPS-only explicit CORS origins, a non-placeholder signing secret, and explicit persistent SQLite/thumbnail paths. Added configurable log level and SQLite busy timeout.
- Added `/health` and `/api/health` process checks plus `/ready` and `/api/ready` database checks with safe responses. App-owned backend logs use JSON formatting, and request identifiers remain on API responses.
- Added a shared lifespan-managed `httpx.AsyncClient` for external provider calls, request-specific timeouts, and safe startup/shutdown. Removed immediate reservoir scraping at API startup; scheduled jobs use database leases and Asia/Kolkata scheduling.
- Added a lazy-loaded Reports & Analytics panel, corrected the UrbanInsight package metadata and page description, and retained same-origin API routing via the shared `VITE_API_BASE_URL` configuration.
- Added a non-root backend Docker image, static Nginx frontend image with SPA fallback/proxy and health checks, Compose wiring with persistent `/data`, and ignored `deploy.env`. Updated CI with an API import check and pinned ReportLab in Python requirements.
- Added [DEPLOYMENT.md](./DEPLOYMENT.md) with architecture, environment variables, storage/backup, CORS/TLS, provider setup, CI, scheduler, monitoring, and public-launch blockers.

Not deployed: no hosting provider, public domain, paid resources, billing, or secrets were configured. SQLite and the in-process rate limiter remain single-instance constraints. Anonymous identity is pseudonymous; moderator authentication, shared rate limiting, public-content policies, off-host backups, and hosting-provider operational monitoring remain launch requirements. The production frontend has emitted a large-chunk warning in the latest validated build and should be measured further before broad public launch.

## Prompt 10 — Final launch audit

The final audit is documented in [LAUNCH_READINESS.md](./LAUNCH_READINESS.md). Its status is **NOT READY FOR PUBLIC LAUNCH**: moderator authentication is not implemented, anonymous ownership is not verified identity, rate limits are process-local, provider credentials/health and public deployment are unverified, and persistent hosting/backups are not configured.

### Confirmed corrections made during the audit

- Removed the fixed, invented map-inspector metrics and replaced them with a DEMO/no-historical-series explanation. Population and crime inspector values now have explicit DEMO labels and no longer claim dated authoritative observations.
- Replaced fabricated CPU/latitude/version/network/sync readouts and the static “Admin” identity label with truthful map/transport/account labels.
- Added descriptive titles to interactive Leaflet sample, reservoir, search, draft-location, and UrbanPulse markers for keyboard/accessibility context.
- Excluded seeded reservoir rows (blank source URL) from the historical-reading API. Synthetic overflow dates remain available only with an explicit DEMO label and explanation. Cached current reservoir readings use a neutral “Reservoir Stock” label.
- Added a regression test proving seeded history is excluded while source-attributed provider rows are retained.

### Final verification

- Frontend TypeScript check passed; frontend tests: **35 passed**.
- Backend import check passed; backend tests: **60 passed**.
- Production build passed with a **1,172.48 kB** main JavaScript chunk warning (340.12 kB gzip).
- Docker Compose configuration passed with a temporary example environment file; Docker image build was unavailable because the Docker daemon was not running.
- Browser smoke checks opened the dashboard and UrbanPulse panel; the map shell had no horizontal overflow at 1440, 768, or 390 px, and sample markers exposed title text. This was not a full end-to-end or assistive-technology test.
- GitHub Actions workflow configuration was reviewed; GitHub reported zero workflow runs on `main`. No live provider calls or deployment were performed.

### Remaining launch blockers and limitations

- Add account authentication and a trusted role-based moderator workflow before promising official report review/status changes. Keep status updates fail-closed in the meantime.
- Decide public-report privacy, retention, takedown, and abuse policies. Anonymous cookie identities can be cleared or rotated by users.
- Configure and verify a single-instance host, HTTPS ingress, persistent writable SQLite storage, stable production secret, provider credentials, backups, restore procedures, and monitoring.
- Use shared rate limiting before scaling beyond one process/instance. Verify provider quotas, coverage, freshness, and error behavior with approved credentials.
- Real reservoir history is not currently persisted by the refresh path; the chart now correctly remains empty until provider-attributed observations exist. Population/crime and the overflow calendar remain DEMO only.

## Prompt 11 — Responsive UI

Added [RESPONSIVE_DESIGN.md](./RESPONSIVE_DESIGN.md) documenting the responsive breakpoints, navigation, map behavior, PWA status, and verification limits.

- Kept the single Leaflet map and existing dashboard modules. The map now refreshes its dimensions for container changes, orientation changes, and visual viewport resizing, and exposes Leaflet zoom controls.
- Added a mobile quick-navigation bar for Map, Modules, Reports, Saved Places, and UrbanPulse. The existing module selector continues to provide access to Regional Matrix, Travel Planner, and remaining dashboard modules.
- Adapted the map command bar, urban layer deck, inspector, map legend, UrbanPulse panel, dialogs, and touch controls for narrow viewports. Tablet side panels use narrower fluid widths; mobile uses a compact layer panel, scrollable inspector sheet, and full-screen UrbanPulse panel.
- Added safe-area spacing, focus-visible styling, touch-sized controls, mobile-friendly input sizing, responsive landing typography, and reduced-motion support. Regional Matrix retains a horizontal comparison-table scroll area rather than hiding source/status details.
- Deferred Construction, Lighting, Reservoir, and Regional Matrix panels into separate frontend chunks. The reservoir chart bundle is no longer part of the initial dashboard JavaScript.
- Removed the stale web manifest link because the referenced file was absent. No PWA installation or offline caching is claimed or implemented.

### Prompt 11 verification

- Frontend TypeScript check passed; frontend tests: **35 passed**.
- Production build passed with a reduced but still oversized main chunk warning (main JS: **771.23 kB** minified, **223.38 kB** gzip). The reservoir chart bundle is **360.07 kB** minified and is deferred; Reports, Regional Matrix, Construction, and Lighting are also split into deferred chunks.
- Browser layout bounds were checked at 360×800, 375×812, 390×844, 430×932, 768×1024, 1024×768, 1366×768, and 1920×1080. The rendered document and map shell reported no horizontal overflow at the measured sizes. Browser viewport resize timing affected some intermediate height measurements, so these checks are not a substitute for device-level testing.
- Mobile browser smoke interactions opened Regional Matrix, Travel Planner, Construction, Reservoirs, Lighting, UrbanPulse, Saved Locations, and Reports; dialogs fit a 360×800 viewport. No report was submitted. No browser automation framework is configured in the repository; existing frontend tests are not DOM/layout tests. A committed automated interaction suite and physical iOS/Android keyboard, touch, and PDF checks remain outstanding.
- Complete end-to-end browser, full panel responsive, keyboard/screen-reader, repeated module-switch cleanup, and visual PDF checks. The frontend test suite is utility/API-focused, and the backend has no configured lint/type-check command.

## Prompt 12 — Supabase authentication and UrbanPulse RBAC

The approved provider architecture is documented in [AUTHENTICATION_SECURITY.md](./AUTHENTICATION_SECURITY.md). The implementation preserves React/Vite, FastAPI, and SQLite; no external account, deployment, or secret credential was created.

- Added Supabase browser sign-in, registration, email confirmation callback handling, password reset/update, refresh-aware access-token attachment, account status UI, and verified-user-only access to saved locations, alert history, and generated reports.
- Added FastAPI Supabase JWKS validation for asymmetric tokens, including issuer, audience, expiry, subject, session ID, and signed `email_verified` claim checks. Application roles are read from persistent SQLite, never from client metadata or user-submitted role claims.
- Added persistent verified-user/moderator/admin roles, role-change audit records, admin-only role/audit endpoints, a trusted command-line role provisioner, and persisted per-session revocation.
- Restricted all saved-location/alert and generated-report operations to verified principals and scoped ownership to immutable provider subjects. Added explicit browser-cookie-based transfer for legacy saved data; conflicting data is not silently discarded.
- Protected official UrbanPulse status transitions to moderators/admins. Status history records previous/new status, timestamp, actor subject, and note. Added moderator controls in the existing report-detail UI and admin audit visibility. Public submissions/support/votes remain available.
- Added [AUTHENTICATION_SECURITY.md](./AUTHENTICATION_SECURITY.md) with provider setup and operational constraints; updated this audit and [LAUNCH_READINESS.md](./LAUNCH_READINESS.md). Added Supabase environment-variable examples without secrets.

### Prompt 12 verification and remaining blockers

- Backend auth tests use generated local RSA keys and a mocked JWKS loader; no live provider call was made. Full backend suite: **68 passed** (APScheduler was missing from the local environment and was installed from the existing requirements manifest to complete the run).
- Targeted tests passed: authentication/RBAC **8**, UrbanPulse **9**, saved locations **7**, report ownership **5**.
- Frontend tests: **36 passed**. TypeScript check passed. Production build passed; main bundle is **782.56 kB minified / 227.08 kB gzip**, and Vite still warns about chunks larger than 500 kB.
- `npm audit --omit=dev` reported **16 dependency advisories** (2 critical, 9 high, 3 moderate, 2 low), including critical findings in `protobufjs` and `proxy-addr`. They were not changed as part of this auth-focused phase and remain a launch blocker.
- Supabase URL/key, asymmetric signing configuration, custom token hook, verified-email claims, SMTP, redirect URLs, persistent deployment settings, and end-to-end provider behavior still require user-owned setup and testing. The app is **not** claimed to be production-ready.

## Prompt 13 — Remove Supabase auth, add anonymous session IDs and UrbanPulse photo upload

Documented in [ANONYMOUS_SESSIONS_AND_UPLOADS.md](./ANONYMOUS_SESSIONS_AND_UPLOADS.md) and [AUTHENTICATION_SECURITY.md](./AUTHENTICATION_SECURITY.md).

- **Removed Supabase authentication:** Deleted `src/lib/supabase.ts`, `src/components/AuthProvider.tsx`, `src/components/AuthPanel.tsx`, `server/app/auth.py`, `server/app/routers/auth.py`, `server/app/provision_role.py`, and `server/tests/test_authentication.py`; removed `@supabase/supabase-js` from `package.json`/`package-lock.json` and `PyJWT[crypto]` from `server/requirements.txt`; removed Supabase environment variables from `.env.example`, `server/.env.example`, and `server/app/config.py`; removed all sign-in/sign-up/password-reset UI and auth-gated frontend routes from `src/App.tsx` and `src/index.css`.
- **Per-visit backend anonymous sessions:** Added `POST /api/anonymous-session` (`server/app/routers/sessions.py`), `anonymous_sessions` SQLite table with expiration and cleanup, and `require_anonymous_session` (`X-UrbanInsight-Session-ID` header validation). Frontend requests a fresh session on every full page load into React state (never `localStorage`/`sessionStorage` or fingerprinting) and displays `Anonymous ID: UIN-XXXXXXXX`.
- **UrbanPulse integration and safe migrations:** Extended `community_reports` with nullable `session_id`, `session_display_id`, `incident_at`, `photo_media_key`, `photo_mime_type`, `photo_width`, and `photo_height` columns without altering or fabricating IDs on existing reports. Reports retain their submitter session ID after session expiration.
- **Secure photo upload and display:** Added `server/app/services/image_sanitizer.py` (8 MB limit, JPEG/PNG/WebP only, Pillow decoding, decompression-bomb protection, EXIF/GPS stripping, re-encoding) and `server/app/services/media_storage.py` (`MediaStorage`/`LocalMediaStorage` with random server-side filenames and path-traversal guards), plus `GET /api/community/reports/{id}/photo` (no `StaticFiles` exposure). Updated `UrbanPulsePanel.tsx` with incident date/time, optional photo upload + camera capture, preview/remove/replace, upload progress, card/detail photo rendering, and click-to-enlarge preview modal.
- **Security preserved:** Official status updates (`PATCH /api/community/reports/{id}/status`) remain disabled (`403 MODERATION_DISABLED`); anonymous sessions cannot grant moderator/admin roles or bypass IP-based rate limits.
- **Verification:** `npm run lint` (`tsc --noEmit`) passed; `npm test` passed (**39 passed**); `npm run build` passed (`dist/assets/index-CXRO-SdC.js` 785.31 kB / 227.41 kB gzip); backend suite passed (**67 passed**).
