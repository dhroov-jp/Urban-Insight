# Regional Matrix

## Architecture and area selection

The comparison panel is part of the existing React/Vite application and uses the existing Leaflet map, API client, geocoder, and FastAPI services. It does not create another map or a comparison-specific backend endpoint.

Users can add named point samples by clicking the map or searching through the existing Nominatim geocoder. They can draw a polygon or rectangle with the existing Leaflet Draw dependency. Boundaries are limited to 100 coordinates and 400 km²; at most five areas can be compared at once. Areas can be renamed, removed, or cleared. Selections remain in the current application session and are not saved as named regions.

Provider services currently accept coordinates, not arbitrary comparison polygons. Therefore a drawn polygon is displayed as a boundary, but measurements are requested at its centroid. They are point samples, not polygon averages. No area aggregation is inferred.

## Metrics and source mapping

| Metric | Data source and coverage | Unit and method | Status behavior |
|---|---|---|---|
| Traffic congestion | Existing `/api/urban/traffic` endpoint; TomTom Traffic Flow API at the selected point/road segment. Requires the backend `TOMTOM_API_KEY`. | Percent congestion, calculated by the backend as `(1 - current speed / free-flow speed) × 100`, clamped to 0–100. | `ESTIMATED` for a fresh provider-backed derived value; `CACHED` when that provider response is reused from the in-session 60-second cache; `DEMO` when the backend returns its deterministic fallback; `UNAVAILABLE` for no road segment, invalid data, or request failure. |
| Air quality index | Existing `/api/urban/aqi` endpoint; WAQI's returned nearest monitoring station for the selected point. Requires the backend `WAQI_API_KEY`. | WAQI AQI points. This is a station reading, not a polygon average. Station name, distance, and provider observation time are included when returned. | `LIVE` for a successful provider request; `CACHED` for an in-session 60-second result; `DEMO` for the backend's deterministic fallback; `UNAVAILABLE` for invalid/missing provider data or request failure. |
| Nighttime radiance | Existing `/api/lighting/check` service; NASA VIIRS Black Marble readings stored by the backend. The response describes approximately 500 m resolution and includes an observation date when a value exists. | The API returns a radiance value but does not declare its unit. The matrix therefore displays it as provider radiance units and does not chart or rank it. | `CACHED` for a real stored satellite observation; `DEMO` for seeded lighting values; `UNAVAILABLE` when no numeric reading is returned. The backend response time is not the provider-ingestion time; the observation date is shown separately. |
| Population density | Existing `mumbai_zones` records, seeded with hardcoded values in `server/app/db.py`; no source date or provider provenance is stored. | Existing reference values are presented elsewhere as persons/km², but the seeded table does not establish a verifiable measurement period or method. | Demo-only; excluded from comparisons. |
| Crime indicators | Same seeded `mumbai_zones` records; no connected crime-data provider or source period is recorded. | Existing values have been labelled as incidents per 10,000 population in parts of the UI, but the stored data does not document a compatible reporting method or time period. | Demo-only; excluded from comparisons. |
| Legacy heatmap points | `INITIAL_DATA` in `src/types.ts`, including traffic, AQI, population, and crime sample coordinates. | Hand-authored sample values. | `DEMO`; retained for the existing map demonstration and never used as comparison measurements. |

Construction activity is an AOI-based satellite analysis, not a point metric, and can trigger costly provider processing; it is not automatically requested for every comparison. Reservoir readings describe specific Mumbai reservoirs, not general urban areas. UrbanPulse reports are not aggregated into this matrix. These metrics are not included.

## Status and timestamps

- **LIVE** means a real provider response was received for this comparison request.
- **CACHED** means an earlier provider response is being reused within this browser session, or that a satellite observation was retrieved from the backend's stored readings. The original observation date and API fetch time are shown separately when available.
- **ESTIMATED** identifies documented derived measurements. Traffic congestion is calculated from TomTom speed inputs, and the formula is shown; it is not treated as a direct provider observation or synthetic result.
- **DEMO** identifies synthetic or seeded readings and is never represented as a live observation.
- **UNAVAILABLE** means there is no valid numeric measurement. Missing values remain empty/unavailable, never zero.

Traffic and AQI requests reuse the shared API base URL, request timeout, cancellation, and in-flight de-duplication from `apiClient`. The Regional Matrix also retains successful responses for 60 seconds per exact metric/location. Reused responses display `CACHED`, their original fetch timestamp, and the in-session cache age. Errors are not cached.

## Fair comparison rules

- All values identify their metric, unit, source, status, observation time, API fetch time, and geographic scope.
- Traffic comparisons use the same normalized congestion percentage. A bar comparison appears only when all displayed areas have valid ESTIMATED/CACHED values fetched within five minutes.
- AQI charts are shown only when every area has valid LIVE/CACHED values and their observation times are within 24 hours. Individual station names and distances remain visible.
- Demo and unavailable values are not charted or ranked.
- Nighttime radiance is displayed in the table only because the current API does not define its unit; no cross-area ranking or chart is produced.
- No historical trend is generated. Although the lighting service can return a limited history, the matrix currently uses only its latest available observation.

## Update frequency and limitations

Traffic and AQI values are requested on demand and may be demo fallbacks if their backend credentials are absent. The matrix does not make live-provider claims for those fallbacks. WAQI observation times may differ by station, and the selected station can be some distance from the point.

Lighting uses readings already stored by the backend. It is not a live satellite overpass, and the exact provider-ingestion timestamp and radiance unit are not exposed by the current response. These limitations are surfaced rather than inferred.

No predefined or saved regions currently exist. There is no backend spatial aggregation, polygon comparison endpoint, or compatible regional population/crime source. Those capabilities require authoritative, dated, geographically consistent datasets before they can be added.

## Tests

Run `npm test` for deterministic tests covering polygon validation/centroids, area add/remove limits, provider/demo/cached/unavailable status mapping, missing values, and chart-compatibility windows. The tests mock provider results and do not call live services. Backend provider behavior remains covered by the existing `server/tests/test_provider_api.py` suite.
