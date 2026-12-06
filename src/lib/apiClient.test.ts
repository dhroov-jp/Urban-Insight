import { strict as assert } from 'node:assert';
import { afterEach, test } from 'node:test';
import { API_BASE_URL, ApiRequestError, apiRequestKey, apiUrl, normalizeApiBaseUrl, requestJson, SESSION_HEADER, setAnonymousSessionIdProvider } from './apiClient';
import { lightingStatusLabel, providerStatusLabel, REGIONAL_MATRIX_STATUS_LABEL, reservoirStatusLabel } from './dataStatus';
import { isLatestSelectionRequest, selectionRequestKey } from './selectionRequest';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setAnonymousSessionIdProvider(null);
});

test('resolves a configured backend URL without changing relative development URLs', () => {
  assert.equal(normalizeApiBaseUrl('https://api.example.test///'), 'https://api.example.test');
  assert.equal(normalizeApiBaseUrl(undefined), '');
  assert.equal(apiUrl('/api/urban/traffic', 'https://api.example.test/'), 'https://api.example.test/api/urban/traffic');
  assert.equal(apiUrl('/api/urban/traffic', ''), '/api/urban/traffic');
  assert.equal(typeof API_BASE_URL, 'string');
});

test('request keys distinguish endpoints, query inputs, and request bodies', () => {
  assert.notEqual(apiRequestKey('/api/urban/traffic?lat=1&lng=2'), apiRequestKey('/api/urban/traffic?lat=1&lng=3'));
  assert.notEqual(
    apiRequestKey('/api/travel/predict', { method: 'POST', body: '{"travel_mode":"car"}' }),
    apiRequestKey('/api/travel/predict', { method: 'POST', body: '{"travel_mode":"walking"}' }),
  );
});

test('data status labels distinguish live, demo, cached, missing, and error results', () => {
  assert.equal(REGIONAL_MATRIX_STATUS_LABEL, 'DEMO DATA');
  assert.equal(providerStatusLabel('ok', false), 'SOURCE');
  assert.equal(providerStatusLabel('ok', true), 'DEMO');
  assert.equal(providerStatusLabel('error', false), 'ERROR');
  assert.equal(providerStatusLabel('no_segment_found', false), 'NO DATA');
  assert.equal(reservoirStatusLabel('live'), 'LIVE');
  assert.equal(reservoirStatusLabel('cached'), 'CACHED');
  assert.equal(reservoirStatusLabel('unavailable'), 'UNAVAILABLE');
  assert.equal(lightingStatusLabel({ status: 'ok', is_mock: false, date_used: '2026-12-01' }, false), 'NASA VIIRS');
  assert.equal(lightingStatusLabel({ status: 'demo', is_mock: true }, false), 'DEMO DATA');
  assert.equal(lightingStatusLabel({ status: 'no_data', is_mock: false }, false), 'No data');
  assert.equal(lightingStatusLabel(null, true), 'Loading');
  assert.equal(lightingStatusLabel(null, false), 'No data');
});

test('includes cookies for the signed anonymous API identity', async () => {
  let credentials: RequestCredentials | undefined;
  globalThis.fetch = async (_input, init) => {
    credentials = init?.credentials;
    return new Response('{"ok":true}', { status: 200 });
  };
  await requestJson('/api/test/credentials');
  assert.equal(credentials, 'include');
});

test('attaches X-UrbanInsight-Session-ID and never coalesces requests across sessions', async () => {
  let sessionId = '11111111-1111-4111-8111-111111111111';
  const observedSessions: string[] = [];
  globalThis.fetch = async (_input, init) => {
    observedSessions.push(new Headers(init?.headers).get(SESSION_HEADER) ?? '');
    await new Promise(resolve => setTimeout(resolve, 5));
    return new Response('{"ok":true}', { status: 200 });
  };
  setAnonymousSessionIdProvider(() => sessionId);

  const first = requestJson('/api/private/profile');
  sessionId = '22222222-2222-4222-8222-222222222222';
  const second = requestJson('/api/private/profile');
  await Promise.all([first, second]);

  assert.deepEqual(observedSessions.sort(), [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  ]);
});

test('returns successful JSON payloads', async () => {
  globalThis.fetch = async () => new Response('{"status":"ok","value":42}', { status: 200 });
  assert.deepEqual(await requestJson('/api/test/success'), { status: 'ok', value: 42 });
});

test('surfaces safe HTTP errors with their API message and status', async () => {
  globalThis.fetch = async () => new Response(
    '{"detail":{"code":"RATE_LIMIT_EXCEEDED","message":"Try again later."}}',
    { status: 429, statusText: 'Too Many Requests' },
  );
  await assert.rejects(
    requestJson('/api/test/rate-limited'),
    error => error instanceof ApiRequestError
      && error.status === 429
      && error.code === 'RATE_LIMIT_EXCEEDED'
      && error.message === 'Try again later.',
  );
});

test('rejects invalid JSON from a successful API response', async () => {
  globalThis.fetch = async () => new Response('<html>not json</html>', { status: 200 });
  await assert.rejects(
    requestJson('/api/test/invalid-json'),
    error => error instanceof ApiRequestError && error.message.includes('invalid JSON'),
  );
});

test('aborts and reports a request timeout', async () => {
  let fetchAborted = false;
  globalThis.fetch = (_input, init): Promise<Response> => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      fetchAborted = true;
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
  await assert.rejects(
    requestJson('/api/test/timeout', {}, { timeoutMs: 5 }),
    error => error instanceof ApiRequestError && error.message.includes('timed out'),
  );
  assert.equal(fetchAborted, true);
});

test('a map response is valid only for the currently selected location', () => {
  const previous = selectionRequestKey(19.05, 72.82);
  const selected = selectionRequestKey(19.06, 72.83);
  const controller = new AbortController();
  assert.equal(isLatestSelectionRequest(previous, selected, controller.signal), false);
  assert.equal(isLatestSelectionRequest(selected, selected, controller.signal), true);
  controller.abort();
  assert.equal(isLatestSelectionRequest(selected, selected, controller.signal), false);
});

test('deduplicates concurrent identical requests', async () => {
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return new Response('{"ok":true}', { status: 200 });
  };

  const [first, second] = await Promise.all([
    requestJson<{ ok: boolean }>('/api/test?lat=1&lng=2'),
    requestJson<{ ok: boolean }>('/api/test?lat=1&lng=2'),
  ]);
  assert.equal(fetchCount, 1);
  assert.deepEqual(first, second);
});

test('cancels the underlying request when its only caller aborts', async () => {
  let fetchAborted = false;
  globalThis.fetch = (_input, init): Promise<Response> => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      fetchAborted = true;
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });

  const controller = new AbortController();
  const request = requestJson('/api/test/cancel', { signal: controller.signal });
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(fetchAborted, true);
});

test('does not start a request for an already-aborted selection', async () => {
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    return new Response('{"ok":true}', { status: 200 });
  };
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(requestJson('/api/test/already-aborted', { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(fetchCount, 0);
});

test('one cancelled caller does not cancel a request shared by another caller', async () => {
  let fetchCount = 0;
  let fetchAborted = false;
  globalThis.fetch = (_input, init): Promise<Response> => {
    fetchCount += 1;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => resolve(new Response('{"ok":true}', { status: 200 })), 10);
      init?.signal?.addEventListener('abort', () => {
        fetchAborted = true;
        clearTimeout(timeout);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
  };

  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = requestJson('/api/test/shared', { signal: firstController.signal });
  const second = requestJson('/api/test/shared', { signal: secondController.signal });
  firstController.abort();

  await assert.rejects(first, { name: 'AbortError' });
  assert.deepEqual(await second, { ok: true });
  assert.equal(fetchCount, 1);
  assert.equal(fetchAborted, false);
});
