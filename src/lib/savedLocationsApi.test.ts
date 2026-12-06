import { strict as assert } from 'node:assert';
import { afterEach, test } from 'node:test';
import {
  createSavedLocation,
  fetchPersonalAlerts,
  formatSavedLocationDate,
  saveLocationPreferences,
  validateSavedLocation,
  type SavedLocationDraft,
} from './savedLocationsApi';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const validDraft: SavedLocationDraft = {
  name: 'Home',
  latitude: 19.076,
  longitude: 72.8777,
};

test('validates saved location names, coordinate bounds, and description length', () => {
  assert.deepEqual(validateSavedLocation(validDraft), []);
  assert.ok(validateSavedLocation({ ...validDraft, name: '  ' }).some((error) => error.includes('Name')));
  assert.ok(validateSavedLocation({ ...validDraft, latitude: 91 }).some((error) => error.includes('Latitude')));
  assert.ok(validateSavedLocation({ ...validDraft, longitude: Number.NaN }).some((error) => error.includes('Longitude')));
  assert.ok(validateSavedLocation({ ...validDraft, description: 'x'.repeat(161) }).some((error) => error.includes('Description')));
});

test('formats alert timestamps as DD-MM-YYYY in Asia/Kolkata', () => {
  assert.equal(formatSavedLocationDate('2026-12-02T10:00:00Z'), '02-12-2026 15:30');
  assert.equal(formatSavedLocationDate('invalid'), 'Unavailable');
});

test('creates a saved location with explicit coordinates and handles backend errors', async () => {
  let url = '';
  let body = '';
  globalThis.fetch = async (input, init) => {
    url = String(input);
    body = String(init?.body);
    return new Response(JSON.stringify({ location: { id: 'loc-1', ...validDraft } }), { status: 201 });
  };
  const created = await createSavedLocation(validDraft);
  assert.equal(created.id, 'loc-1');
  assert.match(url, /\/api\/saved-locations$/);
  assert.equal(JSON.parse(body).latitude, validDraft.latitude);

  globalThis.fetch = async () => new Response('{"detail":"A location already exists nearby."}', { status: 409 });
  await assert.rejects(createSavedLocation(validDraft), /already exists/);
});

test('updates alert preferences and requests paginated personal alert history', async () => {
  const requests: Array<{ url: string; method: string }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), method: init?.method ?? 'GET' });
    if (String(input).includes('/preferences')) {
      return new Response('{"location":{"id":"loc-1"}}', { status: 200 });
    }
    return new Response('{"alerts":[],"total":0,"unread_count":0,"limit":20,"offset":20,"next_offset":null}', { status: 200 });
  };
  const preferences = {
    traffic_enabled: true,
    traffic_threshold: 75,
    air_quality_enabled: false,
    air_quality_threshold: 150,
    urbanpulse_enabled: true,
    urbanpulse_radius_km: 5,
    paused: false,
  };
  await saveLocationPreferences('loc-1', preferences);
  const page = await fetchPersonalAlerts(20, 20);
  assert.equal(page.next_offset, null);
  assert.equal(requests[0].method, 'PUT');
  assert.match(requests[1].url, /offset=20/);
});

