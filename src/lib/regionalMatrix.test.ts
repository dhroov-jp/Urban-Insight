import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  appendRegionalArea,
  canChartMetric,
  createRegionalMetricValue,
  getRegionalPolygonCentroid,
  MAX_REGIONAL_AREAS,
  REGIONAL_METRICS,
  removeRegionalArea,
  validateRegionalPolygon,
  type RegionalArea,
  type RegionalMetricValue,
} from './regionalMatrix';

const pointArea: RegionalArea = {
  id: 'area-a',
  name: 'Area A',
  latitude: 19.05,
  longitude: 72.82,
  selectionType: 'point',
};

const secondPoint: RegionalArea = {
  id: 'area-b',
  name: 'Area B',
  latitude: 19.06,
  longitude: 72.83,
  selectionType: 'point',
};

const square: GeoJSON.Polygon = {
  type: 'Polygon',
  coordinates: [[[72.82, 19.05], [72.83, 19.05], [72.83, 19.06], [72.82, 19.06], [72.82, 19.05]]],
};

test('area selection supports polygons and derives a centroid sample location', () => {
  assert.equal(validateRegionalPolygon(square), null);
  const centroid = getRegionalPolygonCentroid(square);
  assert.ok(Math.abs(centroid.latitude - 19.055) < 0.001);
  assert.ok(Math.abs(centroid.longitude - 72.825) < 0.001);
  assert.match(validateRegionalPolygon({
    type: 'Polygon',
    coordinates: [[[190, 19], [191, 19], [191, 20], [190, 19]]],
  }), /invalid coordinates/i);
});

test('area selection rejects oversized polygons and limits duplicate or excess regions', () => {
  const hugePolygon: GeoJSON.Polygon = {
    type: 'Polygon',
    coordinates: [[[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]]],
  };
  assert.match(validateRegionalPolygon(hugePolygon), /exceeds the 400 km² limit/i);

  const duplicate = { ...pointArea, id: 'duplicate', name: 'Duplicate' };
  assert.deepEqual(appendRegionalArea([pointArea], duplicate), [pointArea]);
  const full = Array.from({ length: MAX_REGIONAL_AREAS }, (_, index) => ({
    ...pointArea,
    id: `area-${index}`,
    latitude: 19 + index,
  }));
  assert.equal(appendRegionalArea(full, secondPoint), full);
  assert.deepEqual(removeRegionalArea([pointArea, secondPoint], pointArea.id), [secondPoint]);
});

test('metric selector contains only existing provider-backed point services', () => {
  assert.deepEqual(REGIONAL_METRICS.map(metric => metric.id), ['traffic', 'aqi', 'lighting']);
});

test('traffic and AQI preserve source status and never turn missing data into zero', () => {
  const trafficDemo = createRegionalMetricValue('traffic', pointArea, {
    status: 'ok',
    congestion_percentage: 0,
    current_speed: 50,
    free_flow_speed: 50,
    road_name: 'Demo Road',
    is_mock: true,
    source: 'Deterministic demo data',
    observed_at: null,
    fetched_at: '2026-12-03T07:00:00Z',
  });
  assert.equal(trafficDemo.value, 0);
  assert.equal(trafficDemo.status, 'DEMO');
  assert.equal(trafficDemo.geographic_scope, 'Selected map point');

  const aqiLive = createRegionalMetricValue('aqi', secondPoint, {
    status: 'ok',
    aqi: 42,
    station_name: 'Monitoring Station',
    distance_km: 2,
    is_mock: false,
    source: 'World Air Quality Index (WAQI)',
    observed_at: '2026-12-03T06:55:00Z',
    fetched_at: '2026-12-03T07:00:00Z',
  });
  assert.equal(aqiLive.status, 'LIVE');
  assert.equal(aqiLive.source, 'World Air Quality Index (WAQI)');
  assert.equal(trafficDemo.status, 'DEMO');

  const missing = createRegionalMetricValue('traffic', pointArea, {
    status: 'no_segment_found',
    congestion_percentage: Number.NaN,
    current_speed: 0,
    free_flow_speed: 0,
    road_name: '',
    is_mock: false,
    source: 'TomTom Traffic Flow API',
    observed_at: null,
    fetched_at: '2026-12-03T07:00:00Z',
    message: 'No road segment found.',
  });
  assert.equal(missing.value, null);
  assert.equal(missing.status, 'UNAVAILABLE');
});

test('session-cached provider data and stored satellite data are not labelled LIVE', () => {
  const cachedTraffic = createRegionalMetricValue('traffic', pointArea, {
    status: 'ok',
    congestion_percentage: 25,
    current_speed: 60,
    free_flow_speed: 80,
    road_name: 'Road',
    is_mock: false,
    source: 'TomTom Traffic Flow API',
    observed_at: null,
    fetched_at: '2026-12-03T07:00:00Z',
  }, { cacheHit: true, cacheAgeSeconds: 30 });
  assert.equal(cachedTraffic.status, 'CACHED');
  assert.equal(cachedTraffic.cache_age_seconds, 30);
  const freshTraffic = createRegionalMetricValue('traffic', pointArea, {
    status: 'ok',
    congestion_percentage: 25,
    current_speed: 60,
    free_flow_speed: 80,
    road_name: 'Road',
    is_mock: false,
    source: 'TomTom Traffic Flow API',
    observed_at: null,
    fetched_at: '2026-12-03T07:00:00Z',
  });
  assert.equal(freshTraffic.status, 'ESTIMATED');

  const lighting = createRegionalMetricValue('lighting', pointArea, {
    status: 'ok',
    classification: 'Normally lit',
    date_used: '2026-12-01',
    radiance_value: 5.2,
    is_mock: false,
    source: 'NASA VIIRS Black Marble',
    fetched_at: '2026-12-03T07:00:00Z',
    message: 'Stored reading.',
  });
  assert.equal(lighting.status, 'CACHED');
  assert.equal(lighting.observed_at, '2026-12-01');
  assert.match(lighting.quality_notes ?? '', /unit/i);

  const seededLighting = createRegionalMetricValue('lighting', pointArea, {
    status: 'demo',
    classification: 'Not evaluated - natural area',
    date_used: '2026-12-01',
    radiance_value: 5.2,
    is_mock: true,
    source: 'Seeded demo data',
    fetched_at: '2026-12-03T07:00:00Z',
    message: 'Seeded sample.',
  });
  assert.equal(seededLighting.status, 'DEMO');
});

test('charts require compatible units, valid status, and a compatible observation window', () => {
  const trafficResponse = (fetchedAt: string, isMock = false) => createRegionalMetricValue('traffic', pointArea, {
    status: 'ok',
    congestion_percentage: 25,
    current_speed: 60,
    free_flow_speed: 80,
    road_name: 'Road',
    is_mock: isMock,
    source: isMock ? 'Deterministic demo data' : 'TomTom Traffic Flow API',
    observed_at: null,
    fetched_at: fetchedAt,
  });
  const comparableTraffic = [
    trafficResponse('2026-12-03T07:00:00Z'),
    trafficResponse('2026-12-03T07:02:00Z'),
  ];
  assert.equal(canChartMetric('traffic', comparableTraffic), true);
  assert.equal(canChartMetric('traffic', [
    trafficResponse('2026-12-03T07:00:00Z', true),
    trafficResponse('2026-12-03T07:02:00Z', true),
  ]), false);
  assert.equal(canChartMetric('traffic', [
    trafficResponse('2026-12-03T07:00:00Z'),
    trafficResponse('2026-12-03T08:00:00Z'),
  ]), false);

  const lightingValues: RegionalMetricValue[] = [
    createRegionalMetricValue('lighting', pointArea, {
      status: 'ok',
      classification: 'Normally lit',
      date_used: '2026-12-01',
      radiance_value: 5.2,
      is_mock: false,
      source: 'NASA VIIRS Black Marble',
      fetched_at: '2026-12-03T07:00:00Z',
      message: 'Stored reading.',
    }),
    createRegionalMetricValue('lighting', secondPoint, {
      status: 'ok',
      classification: 'Normally lit',
      date_used: '2026-12-01',
      radiance_value: 4.8,
      is_mock: false,
      source: 'NASA VIIRS Black Marble',
      fetched_at: '2026-12-03T07:00:00Z',
      message: 'Stored reading.',
    }),
  ];
  assert.equal(canChartMetric('lighting', lightingValues), false);
});
