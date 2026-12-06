# UrbanInsight Final Launch Audit

**Audit date:** 2026-12-04  
**Scope:** Current local working tree after removing Supabase authentication and implementing backend-issued anonymous sessions and UrbanPulse photo uploads. This audit did not deploy the application, provision infrastructure, inspect local secret values, or make live provider requests.

## A. Overall status

# NOT READY FOR PUBLIC LAUNCH

Supabase authentication has been removed and replaced with backend-issued per-visit anonymous session IDs and sanitized local photo uploads for UrbanPulse. The application remains **NOT READY FOR PUBLIC LAUNCH**: trusted moderator authentication for official report status updates, production hosting with persistent writable storage for SQLite and `MEDIA_DIR`, provider health verification, and shared abuse controls remain unverified.

## B. Feature status

| Module | Status | Verified behavior and limits |
|---|---|---|
| Regional Matrix | **Implemented; partially verified** | Map point and polygon selection, multi-area comparison, filtering, and source/status/timestamp fields are implemented and covered by logic tests. Provider values are point samples; a drawn polygon uses its centroid, not a regional average. Live-provider behavior was not exercised. |
| Traffic Congestion | **Conditional; live status unverified** | TomTom integration is present and derives congestion from current/free-flow speed. Missing credentials return deterministic data marked DEMO; provider errors return errors. The map heatmap remains sample data. |
| Air Quality | **Conditional; live status unverified** | WAQI integration is present with station and observation provenance. Missing credentials return deterministic DEMO data; provider errors are not represented as LIVE. |
| Population Density | **Demo-only** | Values come from seeded Mumbai zone records, not a dated provider. The inspector now labels them DEMO and no longer claims a verified measurement year. Nearest-zone lookup has no geographic-distance cutoff. |
| Crime Hotspots | **Demo-only** | Values come from seeded reference records, not an authoritative crime-data feed. The inspector now labels them DEMO and disclaims official data. Do not use for real-world risk decisions. |
| Construction Monitoring | **Implemented; provider-dependent** | Sentinel-2 L2A search and change-analysis paths, AOI validation, thumbnail/result persistence, and caching are present. Requires Copernicus credentials; no live provider call was made. |
| Nighttime Lighting | **Partially implemented; provider-dependent** | NASA VIIRS Black Marble can populate spatial grid readings. Seeded lighting is kept separate and marked DEMO. Coverage is limited to the configured Mumbai grid; it is not a live satellite overpass. |
| Travel Planner | **Implemented; provider-dependent** | Google Routes is used in live mode when configured; quota responses stop repeated attempts during the process cooldown. Explicit demo mode is labelled. No route-provider request was made. |
| Reservoirs | **Partially implemented** | Current BMC/fallback retrieval and last-known snapshot handling are present. The synthetic seeded history is now excluded from the history API; until real history is persisted, the trend view correctly reports no historical data. The overflow calendar remains visible as explicitly labeled DEMO. |
| UrbanPulse | **Implemented; moderation disabled** | Public browsing, session-authenticated submissions (with optional sanitized JPEG/PNG/WebP photo upload up to 8 MB, EXIF stripped), support, and votes are implemented. Official status updates fail closed (`403 MODERATION_DISABLED`) until a trusted moderator authentication mechanism is added. |
| Saved Locations and Alerts | **Implemented; session-scoped** | Saved locations, alert preferences, alert history, and evaluation endpoints are scoped to the active `X-UrbanInsight-Session-ID` visit session. Reloading the page issues a new session ID; cross-visit persistence is not provided without accounts. Rate limits remain process-local. |
| Reports and Analytics | **Implemented; session-scoped** | Report snapshots persist in SQLite, preserve source/status/limitations, and PDFs are generated from session-owned snapshots. Reloading the page starts a new session. PDF rendering was exercised by tests, not visually audited across a full report corpus. |

## C. Critical issues

### Security and trust

- **Anonymous session IDs are not verified user identities.** Every full website load calls `POST /api/anonymous-session` and receives a fresh backend-generated UUID stored in memory and sent via `X-UrbanInsight-Session-ID`. Anonymous IDs do not grant moderator or administrator privileges; official UrbanPulse moderation remains disabled (`403`).
- **Local photo storage requires persistent disk in production.** UrbanPulse uploaded photos are sanitized, stripped of EXIF metadata, and saved under `MEDIA_DIR`. Uploaded images will not survive container/host restarts unless `MEDIA_DIR` is mounted on persistent writable storage.
- **Abuse controls are instance-local.** Rate limits and parts of provider caching are process-local. They are not sufficient for multiple workers/replicas or a large public service.
- **Public report content and location are visible.** Establish retention, privacy notice, abuse response, and takedown policies before accepting unrestricted public submissions.
- FastAPI's default API documentation routes remain enabled. Restrict them at ingress or disable them if the hosting policy requires it.
- The production dependency audit (`npm audit --omit=dev`, 2026-12-03) reported **16 advisories**: 2 critical, 9 high, 3 moderate, and 2 low. Reported critical packages include `protobufjs` and `proxy-addr`; high findings include `vite`, `body-parser`, `postcss`, and others. They were not broadly upgraded in this authentication-focused change and require a separately reviewed dependency update before launch.
- The production configuration enforces HTTPS CORS origins and explicit persistent paths (`DATABASE_PATH`, `THUMBNAIL_DIR`, and `MEDIA_DIR`). No production environment was provisioned or verified.
- No tracked `.env`/credential/key file paths were found; the Git path-history check found only example environment files. No provider secret references were found in frontend source. Local ignored environment-file values were not inspected, and this was not a full historical secret-scanner run.

### Data accuracy

- **Real provider data is conditional, not verified.** TomTom, WAQI, Copernicus, Google Routes, NASA Earthdata, and BMC/reservoir integrations have code paths, but this audit made no provider calls and cannot attest to credentials, quotas, coverage, or current availability.
- Population/crime values and reservoir overflow dates are seeded samples. Population/crime now show DEMO labels; the overflow calendar now states it is synthetic.
- Previous UI placeholders showed fixed metrics, CPU, latitude, version, “Network: Secure”, “Sync: Active”, and “Admin”. The false metric/system claims were removed or replaced with truthful labels. The map's fixed sample points remain DEMO.
- Reservoir relational history was populated with synthetic rows and the live refresh path does not currently persist provider observations into that history table. The history endpoint now excludes rows with an empty source URL; trend data remains unavailable until real observations are stored.
- A selected reservoir can display last-known cached readings. The status panel identifies LIVE/CACHED/UNAVAILABLE; the detail label was changed from “Live Stock” to “Reservoir Stock.”
- Polygon comparison is centroid sampling for point-only providers. It must not be interpreted as a polygon average. Static zone lookup can return the nearest Mumbai sample for locations outside the supported area.

### Persistence, deployment, and operations

- SQLite, local files, scheduler coordination, and rate limiting are suitable only for the documented single-instance configuration. Use persistent writable storage and keep one backend process/worker.
- Schema creation/migrations are performed at application access time in `server/app/db.py`; there is no separate versioned migration command or tested rollback procedure.
- No host, public domain, TLS ingress, persistent volume, off-host backup, restore test, monitoring, or deployment pipeline is configured.
- Docker Compose configuration validates, but Docker images were not built because the Docker daemon is unavailable.
- The production frontend bundle is **1,172.48 kB minified (340.12 kB gzip)** for its main chunk, above Vite's 500 kB warning threshold. Reports is a separate 19.47 kB chunk. Measure hosted performance and plan safe module-level splitting.

## D. Test and verification results

| Check | Result |
|---|---|
| Frontend TypeScript (`npm run lint`) | **Passed** (`tsc --noEmit`; this is not a style linter). |
| Frontend tests (`npm test`) | **Passed: 39 tests, 0 failures.** Tests cover API client session headers, UrbanPulse validation/photo upload/session creation, Regional Matrix, Saved Locations, and Reports APIs. |
| Backend import smoke check | **Passed:** `from server.app.main import app` and title assertion. |
| Backend tests | **Passed: 67 tests, 0 failures.** Includes anonymous session lifecycle/expiry, EXIF stripping, path traversal prevention, upload size/format validation, provider mocks, UrbanPulse permissions/persistence, saved alerts, reports/PDF, and deployment readiness. |
| Production frontend build | **Passed** (`vite build`; main JS chunk 785.31 kB minified / 227.41 kB gzip, with chunk-size warning). |
| Docker Compose configuration | **Passed** using a temporary copy of `deploy.env.example`; the temporary file was removed. |
| Docker image build/run | **Not run:** Docker daemon unavailable. |
| Local `/health` and `/ready` HTTP probes | **Not run successfully:** no backend process was listening on `localhost:8000`. Backend import and automated readiness tests passed. |
| GitHub Actions | Workflow reviewed. GitHub reported **zero workflow runs on `main`**; no remote CI result is available for this uncommitted working tree. |
| Browser checks | Existing dashboard page and UrbanPulse panel opened. Map-shell widths at 1440, 768, and 390 px had no horizontal overflow. Interactive map markers were verified to expose a title and keyboard button role. Other panels and full keyboard/screen-reader flows were not exhaustively tested. |
| External providers / production deployment | **Not verified / not performed.** No live calls, deployment, domain, or paid infrastructure. |

The browser emitted a non-blocking Canvas2D `getImageData` performance warning. Automated tests do not provide full browser-level navigation, Leaflet cleanup, report-submission, PDF visual, or accessibility coverage.

## E. Provider and data-source audit

| Data | Provider / credentials | Coverage, timeout, cache, fallback |
|---|---|---|
| Traffic | TomTom Traffic Flow API; backend `TOMTOM_API_KEY` | Selected road segment. Backend request timeout is 5 seconds; no shared provider-result cache was found. Missing credentials yield deterministic DEMO data; errors remain errors. |
| Air quality | WAQI; backend `WAQI_API_KEY` | Nearest returned station, not an area average. Backend request timeout is 5 seconds; no shared provider-result cache was found. Missing credentials yield deterministic DEMO data. |
| Construction | Copernicus Data Space / Sentinel Hub Sentinel-2 L2A; `SH_CLIENT_ID` and `SH_CLIENT_SECRET` | Validated AOI, maximum area 400 km²; cached construction result TTL is 24 hours. OAuth token is cached in process memory. Provider timeouts use the shared HTTP client/router timeout configuration. |
| Night lighting | NASA VIIRS Black Marble VNP46A2; `BLACKMARBLE_TOKEN` or Earthdata username/password | Sampled on the configured Mumbai grid at approximately 500 m source resolution. Real readings persist in SQLite; seeded fallback remains explicitly DEMO. Token request timeout is 30 seconds; raster-library request timeout was not confirmed. |
| Reservoirs | BMC Hydraulic Engineer's Department/Master Control Centre, with configured fallback source; no provider key | Current readings are normalized and stored in a last-known JSON snapshot; refresh is serialized and scheduled. Cache freshness uses a six-hour interval. Historical provider observations are not currently written by the refresh path; overflow dates are demo-only. |
| Travel | Google Routes API; backend `GOOGLE_MAPS_API_KEY` | Route request timeout is 30 seconds; process-local cache TTL is 300 seconds; quota failure activates a process-local cooldown. Missing key in live mode returns unavailable; explicit demo mode is labeled. |
| Geocoding and map tiles | Nominatim geocoding in the browser; Esri map tiles | No backend credential. Geocoding is subject to provider usage policy; deployment contact/user-agent and request volume should be reviewed. |
| Population/crime | Seeded `mumbai_zones` SQLite records | No external provider or observation period. DEMO only. |
| UrbanPulse | User-submitted reports stored in SQLite | Community-submitted information; not an official municipal feed. |

Quota handling and cache behavior are code-reviewed and covered by deterministic tests where available. Provider availability, actual geographic coverage, and current quotas remain unverified without live credentials and provider calls.

## F. Workflow and accessibility verification

- UrbanPulse server-side validation, persistence, duplicate detection, support deduplication, status history, and the fail-closed moderation permission path are covered by tests. A browser submission was intentionally not made to avoid creating a real report; the full form-to-map workflow was not end-to-end tested.
- Saved-location ownership, preferences, alert history and provider freshness gates are implemented and tested. Cross-device recovery is unavailable without accounts.
- Regional Matrix area validation, comparison statuses, missing values, and compatible chart rules are tested. Live-provider comparisons and actual map-drawing interactions were not exercised in this audit.
- Report snapshot ownership, API errors, PDF response generation, and provenance are covered by tests. No comprehensive multi-page PDF visual/overflow review was performed.
- Regional area layers clear their groups on cleanup; UrbanPulse markers are mounted only while its module is open and deduplicated by report ID. Full repeated module-switch testing was not performed.
- The main map shell did not overflow at the three sampled viewport widths. Marker titles and keyboard roles were verified after correction. Individual panel layouts, focus order, contrast, keyboard-only operation, and assistive-technology behavior require a broader manual test pass.

## G. Deployment requirements

Before any public release:

1. Select a host with a persistent writable volume; use one backend replica and one Uvicorn worker while using SQLite.
2. Configure `APP_ENV=production`, exact HTTPS `CORS_ORIGINS`, absolute persistent `DATABASE_PATH`, `THUMBNAIL_DIR`, and `MEDIA_DIR` (or let `MEDIA_DIR` default beside `DATABASE_PATH`), and trusted proxy IPs only when applicable.
3. Keep provider credentials in backend secret storage. Configure only providers that are intended to be live; check quota and usage restrictions.
4. Put TLS/HTTPS ingress in front of the frontend/API and configure SPA fallback and same-origin API proxying, or set public `VITE_API_BASE_URL` at build time for split-host deployment.
5. Test SQLite backup and restore, persistent-volume survival across redeploy, and database recovery before accepting user data.
6. Add shared edge/rate limiting and operational monitoring before scaling beyond one process/instance.
7. Configure a dedicated trusted moderator authentication mechanism before enabling official UrbanPulse report status changes. See [ANONYMOUS_SESSIONS_AND_UPLOADS.md](./ANONYMOUS_SESSIONS_AND_UPLOADS.md) and [AUTHENTICATION_SECURITY.md](./AUTHENTICATION_SECURITY.md).
8. Complete full browser workflow, responsive, keyboard/screen-reader, and abuse/privacy review; require successful CI on the exact release commit.

See [DEPLOYMENT.md](./DEPLOYMENT.md) for variable names and the reference Compose topology. No production values or hosting provider are configured by this audit.

## H. Final launch checklist

- [ ] Choose hosting, domain, HTTPS ingress, and persistent storage.
- [ ] Configure production secrets and verify provider credentials/quotas without exposing them.
- [ ] Decide whether public UrbanPulse submission with per-visit anonymous session IDs is acceptable without accounts; establish privacy, retention, takedown, photo moderation, and abuse processes.
- [ ] Add a trusted moderator authentication workflow before enabling official UrbanPulse status updates (`PATCH /api/community/reports/{id}/status` currently fails closed with `403`).
- [ ] Resolve the current npm audit findings (including critical/high advisories) with a reviewed dependency update.
- [ ] Keep seeded map values and overflow calendar visibly DEMO; do not cite them as evidence.
- [ ] Add and verify persistence for real reservoir history before presenting trends.
- [ ] Test live, cached, demo, unavailable, timeout, and quota states against each configured provider.
- [ ] Configure backups, run a restore drill, and monitor database/storage/worker health.
- [ ] Address bundle size and run hosted performance checks on desktop/tablet/mobile.
- [ ] Complete end-to-end browser, keyboard, screen-reader, and module-switch/map-layer cleanup tests.
- [ ] Confirm the release commit passes GitHub Actions; deploy only after explicit approval.

**Recommended next action:** provision a single-instance host with persistent storage for SQLite and `MEDIA_DIR`, establish moderation/takedown policies and trusted moderator auth if official report status transitions are needed, and verify live provider behavior in staging. See [ANONYMOUS_SESSIONS_AND_UPLOADS.md](./ANONYMOUS_SESSIONS_AND_UPLOADS.md) and [AUTHENTICATION_SECURITY.md](./AUTHENTICATION_SECURITY.md).
