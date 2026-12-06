import { strict as assert } from 'node:assert';
import { afterEach, test } from 'node:test';
import {
  createAnonymousSession,
} from './anonymousSession';
import { setAnonymousSessionIdProvider, SESSION_HEADER } from './apiClient';
import {
  fetchUrbanPulse,
  fetchUrbanPulseReport,
  fetchUrbanPulseStatusHistory,
  formatUrbanPulseDate,
  MAX_URBANPULSE_PHOTO_BYTES,
  PULSE_CATEGORIES,
  resolveUrbanPulsePhotoUrl,
  submitUrbanPulseReport,
  supportUrbanPulseReport,
  urbanPulseFeedState,
  validateUrbanPulsePhoto,
  voteUrbanPulseReport,
  validateUrbanPulseDraft,
  type UrbanPulseDraft,
} from './urbanPulseApi';
import { filterUrbanPulseReports, type UrbanPulseReport } from './urbanPulseApi';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setAnonymousSessionIdProvider(null);
});

const validDraft: UrbanPulseDraft = {
  title: 'Broken road surface',
  category: 'road_damage',
  description: 'A deep pothole is blocking the left lane near the junction.',
  latitude: 19.076,
  longitude: 72.8777,
  location_name: 'Sample test junction',
};

const sampleReports: UrbanPulseReport[] = [
  {
    id: 'report-1',
    title: 'Blocked road',
    description: 'Construction debris blocks the road.',
    category: 'road_damage',
    latitude: 19.076,
    longitude: 72.8777,
    location_name: null,
    created_at: '2026-12-02T10:00:00+00:00',
    updated_at: '2026-12-02T10:00:00+00:00',
    status: 'SUBMITTED',
    support_count: 2,
    confirmations: 0,
    disagreements: 0,
    replies: 0,
  },
  {
    id: 'report-2',
    title: 'Broken streetlight',
    description: 'The streetlight has been out since yesterday.',
    category: 'streetlight_failure',
    latitude: 19.08,
    longitude: 72.88,
    location_name: 'Sample Road',
    created_at: '2026-12-02T11:00:00+00:00',
    updated_at: '2026-12-02T12:00:00+00:00',
    status: 'RESOLVED',
    support_count: 7,
    confirmations: 0,
    disagreements: 0,
    replies: 0,
  },
];

test('validates required report fields and impossible coordinates', () => {
  assert.equal(PULSE_CATEGORIES.length, 10);
  assert.equal(new Set(PULSE_CATEGORIES.map(({ id }) => id)).size, 10);
  assert.deepEqual(validateUrbanPulseDraft(validDraft), []);
  assert.ok(validateUrbanPulseDraft({ ...validDraft, title: '  ' }).some((error) => error.includes('Title')));
  assert.ok(validateUrbanPulseDraft({ ...validDraft, category: '' }).some((error) => error.includes('category')));
  assert.ok(validateUrbanPulseDraft({ ...validDraft, description: 'short' }).some((error) => error.includes('Description')));
  assert.ok(validateUrbanPulseDraft({ ...validDraft, latitude: 91 }).some((error) => error.includes('location')));
  assert.ok(validateUrbanPulseDraft({ ...validDraft, longitude: Number.NaN }).some((error) => error.includes('location')));
});

test('distinguishes loading, empty, failed, and populated feed states', () => {
  assert.equal(urbanPulseFeedState(true, 0, false), 'loading');
  assert.equal(urbanPulseFeedState(false, 0, false), 'empty');
  assert.equal(urbanPulseFeedState(false, 0, true), 'error');
  assert.equal(urbanPulseFeedState(false, 1, false), 'content');
  assert.equal(urbanPulseFeedState(true, 1, false), 'content');
});

test('applies category, status, search, latest, and most-supported filters', () => {
  assert.deepEqual(filterUrbanPulseReports(sampleReports, { category: 'road_damage' }).map(({ id }) => id), ['report-1']);
  assert.deepEqual(filterUrbanPulseReports(sampleReports, { status: 'OPEN' }).map(({ id }) => id), ['report-1']);
  assert.deepEqual(filterUrbanPulseReports(sampleReports, { search: 'streetlight' }).map(({ id }) => id), ['report-2']);
  assert.deepEqual(filterUrbanPulseReports(sampleReports, { sort: 'latest' }).map(({ id }) => id), ['report-2', 'report-1']);
  assert.deepEqual(filterUrbanPulseReports(sampleReports, { sort: 'most_supported' }).map(({ id }) => id), ['report-2', 'report-1']);
});

test('formats report dates in Indian day-month-year and Asia/Kolkata time', () => {
  assert.equal(formatUrbanPulseDate('2026-12-02T10:00:00Z'), '02-12-2026 15:30');
  assert.equal(formatUrbanPulseDate('not-a-date'), '—');
});

test('submits a valid report and returns the persisted backend record', async () => {
  let submittedBody = '';
  globalThis.fetch = async (_input, init) => {
    submittedBody = String(init?.body);
    return new Response(JSON.stringify({ report: { ...sampleReports[0], title: validDraft.title } }), { status: 201 });
  };
  const report = await submitUrbanPulseReport(validDraft);
  assert.equal(report.title, validDraft.title);
  assert.equal(JSON.parse(submittedBody).latitude, validDraft.latitude);
  assert.equal(JSON.parse(submittedBody).category, validDraft.category);
});

test('does not send invalid reports and surfaces failed submissions', async () => {
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    return new Response('{"detail":"Report rejected"}', { status: 422 });
  };
  await assert.rejects(submitUrbanPulseReport({ ...validDraft, longitude: 181 }), /location/);
  assert.equal(fetchCount, 0);
  await assert.rejects(submitUrbanPulseReport(validDraft), /Report rejected/);
  assert.equal(fetchCount, 1);
});

test('requests paginated filtered reports and supports a report through the API', async () => {
  const requests: Array<{ url: string; method: string }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), method: init?.method || 'GET' });
    if (String(input).includes('/support')) {
      return new Response('{"status":"recorded","support_count":8}', { status: 200 });
    }
    if (String(input).includes('/vote')) {
      return new Response('{"status":"recorded","confirmations":3,"disagreements":0}', { status: 200 });
    }
    if (String(input).includes('/status-history')) {
      return new Response('{"history":[{"status":"SUBMITTED","changed_at":"2026-12-02T10:00:00Z","changed_by":"system","note":null}]}', { status: 200 });
    }
    if (String(input).includes('/reports/report-1')) {
      return new Response(JSON.stringify({ report: sampleReports[0] }), { status: 200 });
    }
    return new Response('{"reports":[],"total":0,"limit":20,"offset":0,"next_offset":null}', { status: 200 });
  };
  const page = await fetchUrbanPulse({
    category: 'road_damage',
    status: 'OPEN',
    sort: 'most_supported',
    search: 'pothole',
    offset: 20,
  });
  assert.equal(page.next_offset, null);
  assert.match(requests[0].url, /category=road_damage/);
  assert.match(requests[0].url, /offset=20/);
  const support = await supportUrbanPulseReport('report/1');
  assert.equal(support.support_count, 8);
  assert.equal(requests[1].method, 'POST');
  assert.match(requests[1].url, /report%2F1\/support/);
  assert.equal((await fetchUrbanPulseReport('report-1')).title, sampleReports[0].title);
  const history = await fetchUrbanPulseStatusHistory('report-1');
  assert.equal(history[0].status, 'SUBMITTED');
  const vote = await voteUrbanPulseReport('report-1', 'confirm');
  assert.equal(vote.confirmations, 3);
});

test('validates optional incident photo types, extensions, and 8 MB size limit', () => {
  assert.equal(validateUrbanPulsePhoto({ name: 'pothole.jpg', size: 1024, type: 'image/jpeg' }), null);
  assert.equal(validateUrbanPulsePhoto({ name: 'leak.png', size: 2048, type: 'image/png' }), null);
  assert.equal(validateUrbanPulsePhoto({ name: 'road.webp', size: 4096, type: 'image/webp' }), null);
  assert.match(validateUrbanPulsePhoto({ name: 'empty.jpg', size: 0, type: 'image/jpeg' }) ?? '', /empty/);
  assert.match(
    validateUrbanPulsePhoto({ name: 'huge.jpg', size: MAX_URBANPULSE_PHOTO_BYTES + 1, type: 'image/jpeg' }) ?? '',
    /8 MB/,
  );
  assert.match(validateUrbanPulsePhoto({ name: 'vector.svg', size: 512, type: 'image/svg+xml' }) ?? '', /JPEG, PNG, and WebP/);
  assert.match(validateUrbanPulsePhoto({ name: 'payload.html', size: 512, type: 'text/html' }) ?? '', /JPEG, PNG, and WebP/);
});

test('submits multipart report with photo and anonymous session header, and resolves photo URLs', async () => {
  const sessionId = '33333333-3333-4333-8333-333333333333';
  setAnonymousSessionIdProvider(() => sessionId);
  let capturedBody: unknown;
  let capturedSessionHeader = '';
  globalThis.fetch = async (_input, init) => {
    capturedBody = init?.body;
    capturedSessionHeader = new Headers(init?.headers).get(SESSION_HEADER) ?? '';
    return new Response(JSON.stringify({
      report: {
        ...sampleReports[0],
        session_display_id: 'UIN-33333333',
        photo_url: '/api/community/reports/report-1/photo',
      },
    }), { status: 201 });
  };

  const photoFile = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'road.jpg', { type: 'image/jpeg' });
  const progressEvents: number[] = [];
  const created = await submitUrbanPulseReport(
    { ...validDraft, incident_at: '2026-12-04T10:00', photo: photoFile },
    undefined,
    (pct) => progressEvents.push(pct),
  );
  assert.equal(capturedSessionHeader, sessionId);
  assert.ok(capturedBody instanceof FormData);
  assert.equal((capturedBody as FormData).get('title'), validDraft.title);
  assert.ok((capturedBody as FormData).get('photo') instanceof File);
  assert.equal(created.session_display_id, 'UIN-33333333');
  assert.equal(progressEvents.at(-1), 100);
  assert.equal(resolveUrbanPulsePhotoUrl(created.photo_url), '/api/community/reports/report-1/photo');
  assert.equal(resolveUrbanPulsePhotoUrl(null), null);
});

test('requests a fresh backend anonymous session without caching', async () => {
  let method = '';
  let cacheMode: RequestCache | undefined;
  globalThis.fetch = async (_input, init) => {
    method = init?.method ?? '';
    cacheMode = init?.cache;
    return new Response(JSON.stringify({
      session_id: '44444444-4444-4444-8444-444444444444',
      display_id: 'UIN-44444444',
      created_at: '2026-12-04T10:00:00Z',
      expires_at: '2026-12-05T10:00:00Z',
    }), { status: 201 });
  };
  const session = await createAnonymousSession();
  assert.equal(method, 'POST');
  assert.equal(cacheMode, 'no-store');
  assert.equal(session.display_id, 'UIN-44444444');
});
