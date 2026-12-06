# UrbanInsight Deployment Guide

This guide prepares the existing React/Vite frontend and FastAPI backend for deployment. No hosting provider, domain, paid resource, or public deployment has been selected or created.

## Deployment architecture audit

The application has two deployable parts:

- **Frontend:** React, TypeScript, Vite, Tailwind, Leaflet, and Recharts. `npm ci` uses the committed `package-lock.json`; `npm run build` creates static files in `dist/`.
- **API:** FastAPI under `server/app/`, started as `app.main:app`. The existing providers (TomTom, WAQI, Google Routes, Copernicus, NASA Earthdata, and BMC/reservoir sources) are called by the backend. Provider keys must stay in the backend environment.
- **Persistence:** SQLite stores UrbanPulse submissions, saved locations, alert history, report snapshots, provider/cache data, and related state. Thumbnails and the reservoir snapshot are files beside the configured database. These must be on persistent storage.
- **Jobs:** APScheduler refreshes reservoir and lighting data and evaluates saved-location alerts. Jobs no longer scrape providers during API startup. SQLite leases reduce duplicate job execution when instances share a database, but do not make a multi-host SQLite deployment safe.
- **Security:** CORS uses exact origins, production rejects localhost/wildcard origins, and a production signing secret and explicit storage paths are required. Rate limits remain in process memory. Browser identity is signed and pseudonymous, not account authentication.
- **CI:** GitHub Actions uses `npm ci`, frontend type-check/tests/build, pinned Python requirements, backend tests, and an API import check. There is intentionally no automatic deployment workflow.

### Can deploy now vs. needs setup

The frontend can be built now. The backend can run with optional providers unavailable, but real provider-backed features require their respective credentials. A public deployment additionally needs a real HTTPS domain/origin, persistent writable storage, a private signing secret, a trusted-proxy configuration if proxied, TLS termination, backups, and abuse/moderation policies.

The supplied Docker Compose setup is a provider-neutral reference deployment: one FastAPI process, one persistent SQLite volume, and an Nginx frontend reverse proxy. It exposes only the frontend port. It is not a substitute for an internet-facing TLS ingress, managed backups, operational alerting, authentication, or an external/shared rate limiter.

## Recommended topology

For an initial small deployment, use static frontend hosting plus one FastAPI service on a host with a persistent volume. Keep the frontend and API on the same origin through a reverse proxy where possible; this avoids browser CORS complexity and keeps cookies first-party. If hosting them separately, set the frontend's public `VITE_API_BASE_URL` at build time and set the backend `CORS_ORIGINS` to the exact HTTPS frontend origin.

Use one API replica and one Uvicorn worker while using SQLite and the built-in scheduler. Multi-replica deployment needs a database supported by the application's repository layer, shared rate limiting, and a dedicated/leader-elected worker; PostgreSQL cannot be enabled merely by changing a connection string. A persistent local volume is required for SQLite; ephemeral container filesystems will lose user data on restart or redeploy.

## Docker Compose reference

Docker support uses a production Uvicorn process and static Nginx serving (no Vite development server). The frontend proxies `/api/`, `/static/`, `/health`, and `/ready` to the backend. Nginx falls back to `index.html` for SPA refreshes and gives fingerprinted Vite assets long cache lifetimes.

1. Copy `deploy.env.example` to the ignored `deploy.env`.
2. Set `CORS_ORIGINS` to the actual exact HTTPS frontend origin, replace the example signing secret with a private random value, and add provider credentials only for modules that should use live providers.
3. Keep `TRUSTED_PROXY_IPS` aligned with the frontend's address in the Compose network. If the `172.28.0.0/24` subnet conflicts with the host network, change the subnet and frontend address in `docker-compose.yml` and update `TRUSTED_PROXY_IPS`.
4. Build and start only when you choose to run the service:

   ```powershell
   Copy-Item deploy.env.example deploy.env
   # Edit deploy.env using a secret manager or local editor.
   docker compose up --build -d
   docker compose ps
   docker compose logs --tail 100 backend
   ```

The frontend listens on host port `8080`. Put a TLS-enabled ingress/reverse proxy in front of it for public service; do not expose the backend container directly. `docker compose down` preserves the named `urbaninsight-data` volume. `docker compose down -v` deletes it and must not be used unless data deletion is intended.

The images run the API as a non-root user and do not copy local `.env` files, virtual environments, databases, or `node_modules`. The backend stores its SQLite database, thumbnails, and reservoir snapshot under `/data`. Compose sets production mode and the storage paths; the production settings validator rejects placeholder signing secrets, wildcard or non-HTTPS CORS origins, and missing persistent paths.

The Compose setup uses same-origin proxy routing and leaves `VITE_API_BASE_URL` empty. For a split-host Docker frontend, build `frontend.Dockerfile` with the public API origin as a build argument (`--build-arg VITE_API_BASE_URL=https://api.example.com`) and configure the backend CORS allowlist for the frontend origin. This value is public configuration, never a secret.

## Environment variables

| Variable | Required | Purpose |
|---|---:|---|
| `APP_ENV` | Production | Must be `production` for a public backend. |
| `CORS_ORIGINS` | Production | JSON array of exact HTTPS browser origins, e.g. `["https://app.example.com"]`; no wildcard, path, or trailing slash. |
| `URBANPULSE_SIGNING_SECRET` | Production | Private random value, at least 32 characters. It signs pseudonymous owner cookies; it is not user authentication. |
| `DATABASE_PATH` | Production | SQLite file on a persistent writable volume. |
| `THUMBNAIL_DIR` | Production | Persistent writable directory for generated image assets. |
| `TRUSTED_PROXY_IPS` | When proxied | JSON array of exact proxy IPs/CIDRs. Only configure actual trusted proxies; otherwise forwarded client IPs are ignored. |
| `LOG_LEVEL` | Optional | `DEBUG`, `INFO`, `WARNING`, `ERROR`, or `CRITICAL`; default `INFO`. Avoid debug logging in public production. |
| `ENABLE_SCHEDULER` | Optional | Enables scheduled reservoir, lighting, and alert jobs; default `true`. |
| `DATABASE_BUSY_TIMEOUT_MS` | Optional | SQLite busy timeout (100–60000 ms), default 5000. |
| `SH_CLIENT_ID`, `SH_CLIENT_SECRET` | Optional per feature | Copernicus/Sentinel Hub credentials for construction monitoring. |
| `TOMTOM_API_KEY` | Optional per feature | TomTom traffic provider credential. Without it traffic falls back to clearly labelled demo data. |
| `WAQI_API_KEY` | Optional per feature | WAQI air-quality provider credential. Without it AQI falls back to clearly labelled demo data. |
| `GOOGLE_MAPS_API_KEY` | Optional per feature | Server-side Google Routes credential. Restrict its API and quota. |
| `TRAVEL_DATA_MODE` | Optional | `live` or explicitly labelled `demo`; default `live`. |
| `EARTHDATA_USERNAME`, `EARTHDATA_PASSWORD`, `BLACKMARBLE_TOKEN` | Optional per feature | Credentials/tokens for NASA Black Marble ingestion, depending on configured provider mode. |
| `RESERVOIR_SCRAPER_URL`, `RESERVOIR_FALLBACK_URL` | Optional | Reservoir source URLs; defaults are defined in backend settings. |
| `RATE_LIMIT_*` | Optional | Existing endpoint-specific request limits. The limits are process-local. |
| `VITE_API_BASE_URL` | Optional frontend build setting | Public API base URL only, never a secret. Leave empty for same-origin proxy routing. |

Development defaults are in [`.env.example`](./.env.example) and [`server/.env.example`](./server/.env.example). The Compose example is [`deploy.env.example`](./deploy.env.example). Do not commit `.env`, `.env.local`, `server/.env`, `deploy.env`, or any credential. A value with a `VITE_` prefix is compiled into and visible in the browser.

## Database, persistence, backup, and recovery

The current database is SQLite with WAL mode, foreign keys, schema initialization/migrations from `server/app/db.py`, and a configurable busy timeout. No separate migration command is required today; database initialization occurs when the application accesses the database. The API readiness endpoint checks database connectivity without running provider calls.

Keep `/data/urbaninsight.sqlite3`, `/data/reservoir_latest.json`, and `/data/thumbnails/` on persistent storage. Back up the database using SQLite's online backup API rather than copying a live database file:

```powershell
docker compose exec -T backend python -c "import sqlite3; source=sqlite3.connect('/data/urbaninsight.sqlite3'); target=sqlite3.connect('/data/urbaninsight-backup.sqlite3'); source.backup(target); target.close(); source.close()"
```

Copy backups off the host/volume using the chosen storage provider's backup mechanism and retain encrypted, access-controlled copies. To recover, stop the backend, restore the verified backup to `/data/urbaninsight.sqlite3`, restore the matching reservoir snapshot/thumbnails as applicable, and restart the service. Test recovery periodically. The included named volume protects against container replacement on the same Docker host; it is not an off-host backup.

SQLite is suitable only for the recommended single-instance deployment. Do not mount one SQLite database over a network filesystem and assume it is a safe multi-host database. If multi-instance scaling becomes necessary, migrate the repository/persistence layer and scheduler/rate-limit coordination deliberately.

## API, CORS, domains, and TLS

- Health: `GET /health` and `GET /api/health` indicate that the process is running.
- Readiness: `GET /ready` and `GET /api/ready` return success only when SQLite can obtain a write lock on the configured database.
- Neither endpoint calls external providers or returns credentials, paths, or infrastructure details.
- Configure TLS at the hosting platform's ingress/load balancer. Use HTTPS for the frontend and API. For split-origin deployment, allow only the exact frontend origin in `CORS_ORIGINS`; credentials are enabled, so wildcard origins are invalid.
- Same-origin deployments should leave `VITE_API_BASE_URL` empty and proxy `/api` and `/static` to FastAPI. For separate hosts, set `VITE_API_BASE_URL` during the frontend build to the API's public base URL.
- Client-side route refresh requires the static host to fall back to `index.html`. The included Nginx configuration does this.
- Limit access to API documentation (`/docs`, `/redoc`, OpenAPI schema) at the ingress or disable it in a later production-hardening change if the selected hosting policy requires it.

## Background jobs and external providers

The scheduler runs reservoir refresh daily at 06:15 Asia/Kolkata, lighting ingestion at 06:30, and bounded saved-location alert evaluation on the configured interval. Jobs use SQLite leases to avoid duplicate work when the same SQLite database is shared. The initial API startup does not initiate scraping or provider requests. Run one backend process with the scheduler enabled; disabling the scheduler without providing a separate worker means scheduled updates and alerts will not run.

Provider credentials stay in backend environment variables. Provider availability, quotas, coverage, and freshness are not guaranteed by deployment. Traffic/AQI demo responses remain demo-labelled; cached data remains distinguishable from live data. Geocoding currently uses the existing frontend geocoding service and is subject to that service's usage policy. Reports do not call an additional AI provider and do not invent historical series.

## Public-access security and remaining blockers

- Rate limits are in-memory and reset on process restart; behind one reverse proxy, trust only its actual IP so client IP-based limits work. Before broad public use, add shared gateway/WAF rate controls or a shared rate-limit backend.
- Signed anonymous cookies provide pseudonymous ownership only. Users can lose saved data when cookies are cleared, and anonymous identities are not verified accounts. Account authentication, recovery, and stronger identity controls are not implemented.
- Official UrbanPulse moderation has no deployed moderator login/role workflow. Public users cannot update official status, but a real authorized moderation process must be added before promising official review/resolution.
- Public UrbanPulse reports disclose their content and location. Establish retention, privacy, abuse response, and user-report takedown policies before launch.
- Restrict provider API quotas and permissions, rotate keys through the hosting secret store, and never include provider secrets in frontend build variables or logs.
- Add operator alerts and uptime/database-volume monitoring through the chosen platform. No paid monitoring service is configured here.

## CI/CD, monitoring, and performance

GitHub Actions runs on `main` pushes and pull requests. It uses `npm ci` with `package-lock.json`, TypeScript checks, frontend tests, the production build, pinned backend dependencies, a backend application import check, and backend tests. Tests do not require live provider credentials. No deployment workflow exists; this is intentional until a host and deployment credentials are selected.

Backend application logs are JSON-formatted key/value events with UTC timestamps and request IDs. Request logs include method, path, status, duration, and request ID; they do not include bodies, cookies, authorization headers, or provider keys. Provider failures log error types and safe status information.

The production frontend has a lazy-loaded Reports & Analytics panel. The latest local build previously emitted a large-chunk warning; review production bundle reports and consider additional feature-level code splitting after measuring the hosted initial-load path. Do not hide the warning by raising the threshold without measurement.

## Hosting setup checklist

1. Choose a static host and a FastAPI host with one persistent writable volume; configure an HTTPS domain and TLS.
2. Provision no more than one backend replica for SQLite, and configure the persistent database/thumbnail paths.
3. Set the required production variables and add only the provider credentials for features intended to be live.
4. Set exact `CORS_ORIGINS`; set `VITE_API_BASE_URL` only for split-host deployments.
5. Configure trusted proxy IPs, shared edge rate controls, secret storage, encrypted backups, and recovery procedures.
6. Require CI success before merging/releasing. Deploy manually until a provider-specific workflow is explicitly approved and configured.
7. Verify `/health`, `/ready`, frontend refresh behavior, persistent data after restart, provider failure labels, and restore from backup.

No public deployment, domain purchase, paid resource, or billing configuration is performed by this guide.
