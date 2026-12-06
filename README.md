# Urban Insight

## Run Locally

Install dependencies and start the frontend with `npm install` followed by `npm run dev`.

## Construction Activity Monitoring

This module detects new built-up land (construction activity) within a
user-drawn area of interest (AOI) by comparing the Normalized Difference
Built-up Index (NDBI) between two free Sentinel-2 satellite scenes — a
recent "after" scene and a "before" baseline from ~6 months earlier.

It's implemented as a separate FastAPI backend in [`server/`](server/README.md),
since the satellite raster processing (`rasterio`, polygon vectorization)
is Python-only. The frontend talks to it over `/api/construction/check`,
proxied through Vite in dev (see `vite.config.ts`).

### 1. Get free Copernicus Data Space Ecosystem credentials

Sentinel-2 imagery is accessed via the Copernicus Data Space Ecosystem's
Sentinel Hub APIs, which are free for this kind of use:

1. Create an account at **https://dataspace.copernicus.eu** (free, no credit card).
2. Log in, then go to your **User Settings → OAuth clients**.
3. Click **"Add new OAuth client"**, give it any name, and copy the
   generated **Client ID** and **Client Secret** — the secret is only shown once.

### 2. Configure and run the backend

```bash
cd server
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# edit .env and paste in SH_CLIENT_ID / SH_CLIENT_SECRET from step 1
uvicorn app.main:app --reload --port 8000
```

### 3. Run the frontend as usual

```bash
npm install
npm run dev
```

With the backend running on port 8000, the frontend's dev proxy picks it
up automatically — no extra frontend config needed. Open the app, switch
to the **Construction** tab, draw an AOI on the map, and click
**"Check Construction Activity."**

See [`server/README.md`](server/README.md) for endpoint details, caching
behavior, and architecture notes.

### Frontend API and deployment configuration

All frontend FastAPI clients use `VITE_API_BASE_URL`. Leave it unset during
local development to use the existing Vite proxy to `http://localhost:8000`.
For a deployed frontend, set it at build time to the deployed FastAPI base URL,
for example `VITE_API_BASE_URL=https://api.example.com`; API keys and other
private credentials belong only in the backend environment, never in `VITE_`
variables. Configure `CORS_ORIGINS` in `server/.env` as a JSON array containing
the exact frontend origin(s), including the deployed production origin. The
backend rejects wildcard origins.

### Backend security and production settings

For production, set `APP_ENV=production`, configure `CORS_ORIGINS` as a JSON
array of exact HTTPS frontend origins (without localhost), and set
`URBANPULSE_SIGNING_SECRET` to a private random value of at least 32 characters.
Do not commit the value. Anonymous UrbanPulse identity is held in an HTTP-only
signed cookie; the browser never chooses a voter ID. Community confirmation is
not official verification, and there is no user authentication or photo-upload
endpoint.

The backend applies configurable limits to construction analysis, travel,
provider-backed lookups, community reports/votes/replies, and manual reservoir
refresh. Defaults and environment variable names are listed in
[`server/.env.example`](server/.env.example). Limits currently use in-process
memory; deployments with multiple workers or replicas must enforce equivalent
shared limits at a trusted gateway or shared rate-limit store. Leave
`TRUSTED_PROXY_IPS` empty unless the API is behind known proxies; only then list
their exact IPs/CIDRs so forwarded client addresses can be trusted.

API responses include request IDs and safe security headers. Validation,
provider, and internal errors omit request bodies, secrets, and upstream error
text. AI-generated insights are not currently exposed as a backend API; private
provider credentials must never be placed in frontend `VITE_` variables.

### Travel Intelligence routing

The **Best Time to Travel** planner uses the server-side Google Maps Routes API
for traffic-aware driving predictions. Add a restricted Google Maps API key
with Routes API enabled to `server/.env`:

```bash
GOOGLE_MAPS_API_KEY="your-google-maps-api-key"
TRAVEL_CACHE_TTL_SECONDS=300
MAX_ROUTE_REQUESTS_PER_SEARCH=25
TRAVEL_DATA_MODE=live
```

The planner uses a quota-bounded staged search: strategic departures at
06:00, 08:00, 10:00, 12:00, 14:00, 16:00, 18:00, and 20:00 are evaluated
first, followed by 30-minute refinement around the best result. The request
budget defaults to 25 per search and is configurable. Driving requests use
`TRAFFIC_AWARE_OPTIMAL` and `BEST_GUESS`; walking, bicycle, and transit/train
requests use the corresponding Google route mode. Taxi reuses the car ETA
cache and does not issue a second identical request. Results are cached
server-side by origin, destination, mode, date, and departure time, with
duplicate in-flight requests coalesced. If the provider is unavailable, the
UI shows an explicit routing-unavailable error and never substitutes mock
durations or traffic labels. Set `TRAVEL_DATA_MODE=demo` only for clearly
labelled local UI development data.

## UrbanPulse community intelligence

UrbanPulse is a supplementary, location-aware community feed. Reports are
stored in the existing FastAPI SQLite database, expire after 24 hours, and
remain visibly labelled `UNVERIFIED` until other anonymous citizens confirm
them. They never replace official traffic, AQI, reservoir, lighting, or
construction data.

The global UrbanPulse control is available from the dashboard. Reports can be
filtered by feature, submitted with the current map location, confirmed or
disagreed with, and retrieved through:

- `GET /api/community/reports`
- `POST /api/community/reports`
- `POST /api/community/reports/{report_id}/vote`
- `POST /api/community/reports/{report_id}/replies`

The backend validates coordinates, categories, message length, timestamps,
expiration, and anonymous identifiers. No email, phone number, or personal
profile is exposed.


## Live Reservoir & Lake Stock Tracker

This module provides real-time geospatial diagnostics and historical analytics for Mumbai's 7 water-supply lakes (Bhatsa, Middle Vaitarna, Upper Vaitarna, Tansa, Modak Sagar, Vihar, Tulsi).

### 1. Data Source & Cadence

BMC's Hydraulic Engineer's Department publishes one reading daily at 6:00 AM. 

- **Automated Scraping Schedule**: The backend initiates an automated scraping task once daily at **6:15 AM** local time.
- **Refresh protection**: The backend serves its recent validated snapshot for
  `RESERVOIR_REFRESH_INTERVAL_SECONDS` (default 6 hours) before attempting a
  provider refresh. Concurrent requests share one in-process refresh, and the
  manual refresh endpoint is rate limited by `RESERVOIR_MANUAL_REFRESH_COOLDOWN_SECONDS`.
- **Off-monsoon Resiliency**: Readings are only reliably published during the monsoon window (June–October). Outside this window, the scheduled job tolerates missing days without throwing errors by logging the event and skipping database updates (preventing overwriting existing data with nulls).

### 2. Manual Scraper Trigger

To test or manually refresh the database:
- **Button in UI**: In the left panel of the **Reservoirs** module, click the **"Force Scraping Trigger"** button.
- **REST Endpoint**: Send a POST request to `/api/reservoirs/scrape`; repeated
  manual refresh requests are rate limited and do not bypass the backend refresh interval.

### 3. Environment Configurations

Configure these options in `server/.env`:
- `RESERVOIR_SCRAPER_URL`: Official BMC Hydraulic Engineer's Department / Master Control Centre daily report URL. If it is unavailable or unset, the API serves the last successful normalized snapshot with `sourceStatus: "cached"`; it never fabricates a current report.
- `RESERVOIR_DEMAND_ML_DAY`: Daily citywide consumption demand constant in Million Litres (default: `4200.0` ML/day). Used to calculate the Days of Supply Remaining.


## Nighttime Lighting Adequacy

This module compares available area-level radiance observations from NASA VIIRS Black Marble (VNP46A2) against historical observations. It does not measure individual streetlights or establish street-level outages.

### Data Source & Resolution

- **NASA VIIRS Black Marble (VNP46A2)**: Free via NASA Earthdata.
- **Update Cadence**: The backend attempts a nightly fetch and evaluates available cloud-free readings.
- **Resolution**: The source pixels are approximately 500m. The service samples pixels at its configured grid locations; the result is an area-level brightness comparison, not an individual streetlight assessment.

### Data limitations

- OpenStreetMap/Overpass land-use masking is not implemented. Do not interpret the current natural-area labels as a verified land-use classification.
- When NASA observations are unavailable, the backend may return seeded readings marked `DEMO DATA`. These are sample values and are not classified as real lighting observations.
- Real classifications use available real observations only. A missing or insufficient baseline is reported as not evaluable instead of being inferred from sample data.

### Configuration

Configure Earthdata credentials in `server/.env`:
- `EARTHDATA_USERNAME`
- `EARTHDATA_PASSWORD`

*(Register for free at https://urs.earthdata.nasa.gov)*

## Deployment preparation

See [`DEPLOYMENT.md`](./DEPLOYMENT.md) for the audited architecture, required production environment, persistent SQLite storage, health/readiness endpoints, Docker Compose reference, CI behavior, security limitations, and deployment checklist. No hosting provider or public deployment is configured by the repository.
