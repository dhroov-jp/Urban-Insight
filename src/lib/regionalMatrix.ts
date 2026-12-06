import type { BackendAQIResponse, BackendTrafficResponse } from './api';
import type { LightingCheckResponse } from './lightingApi';

export type RegionalMetricId = 'traffic' | 'aqi' | 'lighting';
export type RegionalMetricStatus = 'LIVE' | 'CACHED' | 'ESTIMATED' | 'DEMO' | 'UNAVAILABLE';

export interface RegionalArea {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  selectionType: 'point' | 'polygon';
  boundary?: GeoJSON.Polygon;
}

export interface RegionalMetricValue {
  metric_id: RegionalMetricId;
  metric_name: string;
  value: number | null;
  unit: string;
  source: string;
  status: RegionalMetricStatus;
  observed_at: string | null;
  fetched_at: string | null;
  geographic_scope: string;
  methodology: string;
  quality_notes: string | null;
  cache_age_seconds: number | null;
}

export type RegionalProviderResponse =
  | BackendAQIResponse
  | BackendTrafficResponse
  | LightingCheckResponse;

export const MAX_REGIONAL_AREAS = 5;
export const MAX_REGIONAL_POLYGON_COORDINATES = 100;
export const MAX_REGIONAL_POLYGON_AREA_KM2 = 400;

export function createRegionalAreaId(): string {
  return `regional-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const REGIONAL_METRICS: Array<{
  id: RegionalMetricId;
  name: string;
  unit: string;
  source: string;
}> = [
  { id: 'traffic', name: 'Traffic congestion', unit: '% congestion', source: 'TomTom Traffic Flow API' },
  { id: 'aqi', name: 'Air quality index', unit: 'WAQI AQI points', source: 'World Air Quality Index (WAQI)' },
  { id: 'lighting', name: 'Nighttime radiance', unit: 'provider radiance units', source: 'NASA VIIRS Black Marble' },
];

const metricConfig = (metricId: RegionalMetricId) =>
  REGIONAL_METRICS.find(metric => metric.id === metricId)!;

export function appendRegionalArea(areas: RegionalArea[], area: RegionalArea): RegionalArea[] {
  if (areas.length >= MAX_REGIONAL_AREAS) return areas;
  const isDuplicate = areas.some(existing =>
    existing.latitude.toFixed(5) === area.latitude.toFixed(5)
    && existing.longitude.toFixed(5) === area.longitude.toFixed(5),
  );
  return isDuplicate ? areas : [...areas, area];
}

export function removeRegionalArea(areas: RegionalArea[], areaId: string): RegionalArea[] {
  return areas.filter(area => area.id !== areaId);
}

function ringAreaSquareKm(ring: GeoJSON.Position[]): number {
  const earthRadiusKm = 6371.0088;
  let total = 0;
  for (let index = 0; index < ring.length - 1; index += 1) {
    const [longitude1, latitude1] = ring[index];
    const [longitude2, latitude2] = ring[index + 1];
    total += (longitude2 - longitude1) * Math.PI / 180
      * (2 + Math.sin(latitude1 * Math.PI / 180) + Math.sin(latitude2 * Math.PI / 180));
  }
  return Math.abs(total * earthRadiusKm * earthRadiusKm / 2);
}

export function validateRegionalPolygon(polygon: GeoJSON.Polygon): string | null {
  if (!polygon || polygon.type !== 'Polygon' || polygon.coordinates.length === 0) {
    return 'Draw a valid polygon or rectangle.';
  }

  const coordinateCount = polygon.coordinates.reduce((count, ring) => count + ring.length, 0);
  if (coordinateCount > MAX_REGIONAL_POLYGON_COORDINATES) {
    return `The boundary may contain at most ${MAX_REGIONAL_POLYGON_COORDINATES} coordinates.`;
  }

  for (const ring of polygon.coordinates) {
    if (ring.length < 4) return 'Each polygon ring must contain at least four coordinates.';
    for (const position of ring) {
      const [longitude, latitude] = position;
      if (
        !Number.isFinite(latitude)
        || !Number.isFinite(longitude)
        || latitude < -90
        || latitude > 90
        || longitude < -180
        || longitude > 180
      ) {
        return 'The boundary contains invalid coordinates.';
      }
    }
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      return 'Polygon rings must be closed.';
    }
  }

  const area = polygon.coordinates.reduce((total, ring, index) => {
    const ringArea = ringAreaSquareKm(ring);
    return total + (index === 0 ? ringArea : -ringArea);
  }, 0);
  if (area <= 0) return 'The polygon must enclose an area.';
  if (area > MAX_REGIONAL_POLYGON_AREA_KM2) {
    return `The selected area exceeds the ${MAX_REGIONAL_POLYGON_AREA_KM2} km² limit.`;
  }
  return null;
}

export function getRegionalPolygonCentroid(polygon: GeoJSON.Polygon): { latitude: number; longitude: number } {
  const ring = polygon.coordinates[0];
  const referenceLatitude = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
  const longitudeScale = Math.cos(referenceLatitude * Math.PI / 180);
  let twiceArea = 0;
  let longitudeTotal = 0;
  let latitudeTotal = 0;

  for (let index = 0; index < ring.length - 1; index += 1) {
    const [longitude1, latitude1] = ring[index];
    const [longitude2, latitude2] = ring[index + 1];
    const x1 = longitude1 * longitudeScale;
    const x2 = longitude2 * longitudeScale;
    const cross = x1 * latitude2 - x2 * latitude1;
    twiceArea += cross;
    longitudeTotal += (x1 + x2) * cross;
    latitudeTotal += (latitude1 + latitude2) * cross;
  }

  if (Math.abs(twiceArea) < Number.EPSILON) {
    return {
      latitude: referenceLatitude,
      longitude: ring.reduce((sum, point) => sum + point[0], 0) / ring.length,
    };
  }
  return {
    latitude: latitudeTotal / (3 * twiceArea),
    longitude: longitudeTotal / (3 * twiceArea * longitudeScale),
  };
}

function geographicScope(area: RegionalArea): string {
  return area.selectionType === 'polygon'
    ? 'Polygon centroid point sample; not an area-wide average'
    : 'Selected map point';
}

export function createUnavailableRegionalMetric(
  metricId: RegionalMetricId,
  area: RegionalArea,
  message: string,
): RegionalMetricValue {
  const config = metricConfig(metricId);
  return {
    metric_id: metricId,
    metric_name: config.name,
    value: null,
    unit: config.unit,
    source: config.source,
    status: 'UNAVAILABLE',
    observed_at: null,
    fetched_at: null,
    geographic_scope: geographicScope(area),
    methodology: 'No valid provider measurement was returned for this location.',
    quality_notes: message,
    cache_age_seconds: null,
  };
}

export function createRegionalMetricValue(
  metricId: RegionalMetricId,
  area: RegionalArea,
  response: RegionalProviderResponse,
  options: { cacheHit?: boolean; cacheAgeSeconds?: number } = {},
): RegionalMetricValue {
  const config = metricConfig(metricId);
  const base = {
    metric_id: metricId,
    metric_name: config.name,
    unit: config.unit,
    geographic_scope: geographicScope(area),
    cache_age_seconds: options.cacheAgeSeconds ?? null,
  };

  if ('congestion_percentage' in response) {
    if (response.status !== 'ok' || !Number.isFinite(response.congestion_percentage)) {
      return createUnavailableRegionalMetric(metricId, area, response.message || 'TomTom returned no usable road-flow measurement.');
    }
    return {
      ...base,
      value: response.congestion_percentage,
      source: response.source,
      status: response.is_mock ? 'DEMO' : options.cacheHit ? 'CACHED' : 'ESTIMATED',
      observed_at: response.observed_at,
      fetched_at: response.fetched_at,
      methodology: 'Congestion is derived by the backend from current speed and free-flow speed: (1 - current/free-flow) × 100.',
      quality_notes: response.is_mock
        ? 'Synthetic provider fallback; not a measured traffic observation.'
        : response.road_name
          ? `Road segment: ${response.road_name}.`
          : null,
    };
  }

  if ('aqi' in response) {
    if (response.status !== 'ok' || !Number.isFinite(response.aqi)) {
      return createUnavailableRegionalMetric(metricId, area, response.message || 'WAQI returned no usable air-quality measurement.');
    }
    return {
      ...base,
      value: response.aqi,
      source: response.source,
      status: response.is_mock ? 'DEMO' : options.cacheHit ? 'CACHED' : 'LIVE',
      observed_at: response.observed_at,
      fetched_at: response.fetched_at,
      methodology: 'Uses the WAQI index from the nearest returned monitoring station; it is not a polygon average.',
      quality_notes: response.is_mock
        ? 'Synthetic provider fallback; not a measured station observation.'
        : `${response.station_name}${Number.isFinite(response.distance_km) ? `, ${response.distance_km} km away` : ''}.`,
    };
  }

  if (!Number.isFinite(response.radiance_value) || response.radiance_value === undefined) {
    return createUnavailableRegionalMetric(metricId, area, response.message || 'No valid satellite radiance value is available.');
  }
  if (response.is_mock) {
    return {
      ...base,
      value: response.radiance_value,
      source: response.source,
      status: 'DEMO',
      observed_at: response.date_used ?? null,
      fetched_at: response.fetched_at ?? null,
      methodology: 'Seeded sample readings from the lighting service; not provider observations.',
      quality_notes: response.message,
    };
  }
  if (response.status !== 'ok') {
    return createUnavailableRegionalMetric(metricId, area, response.message || 'Satellite radiance is not currently comparable.');
  }
  return {
    ...base,
    value: response.radiance_value,
    source: response.source,
    status: 'CACHED',
    observed_at: response.date_used ?? null,
    fetched_at: response.fetched_at ?? null,
    methodology: 'Latest valid NASA VIIRS Black Marble reading stored by the backend; approximately 500 m resolution.',
    quality_notes: 'The service does not declare a radiance unit, so this value is shown without a cross-area chart or ranking.',
  };
}

export function canChartMetric(metricId: RegionalMetricId, values: RegionalMetricValue[]): boolean {
  if (values.length < 2 || values.some(value =>
    value.metric_id !== metricId
    || value.value === null
    || !Number.isFinite(value.value)
    || !['LIVE', 'CACHED', ...(metricId === 'traffic' ? ['ESTIMATED'] : [])].includes(value.status)
    || value.unit !== values[0].unit,
  )) {
    return false;
  }

  if (metricId === 'lighting') return false;
  const timestamps = values.map(value => Date.parse(
    metricId === 'traffic' ? value.fetched_at ?? '' : value.observed_at ?? '',
  ));
  if (timestamps.some(timestamp => !Number.isFinite(timestamp))) return false;
  const span = Math.max(...timestamps) - Math.min(...timestamps);
  return metricId === 'traffic' ? span <= 5 * 60_000 : span <= 24 * 60 * 60_000;
}
