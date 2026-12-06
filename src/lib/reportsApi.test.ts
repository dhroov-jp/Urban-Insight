import { strict as assert } from 'node:assert';
import { afterEach, test } from 'node:test';
import {
  createUrbanReport,
  downloadUrbanReportPdf,
  fetchUrbanReportHistory,
  formatReportDate,
  validateReportDraft,
  type ReportDraft,
} from './reportsApi';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const validDraft: ReportDraft = {
  title: 'Area comparison',
  description: 'Latest available readings only.',
  areas: [{
    id: 'area-1',
    name: 'Sample area',
    latitude: 19.076,
    longitude: 72.8777,
    selectionType: 'point',
  }],
  modules: ['regional_matrix'],
};

test('validates report title, area coordinates, module selection, and duplicate areas', () => {
  assert.deepEqual(validateReportDraft(validDraft), []);
  assert.ok(validateReportDraft({ ...validDraft, title: ' ' }).length > 0);
  assert.ok(validateReportDraft({
    ...validDraft,
    areas: [{ ...validDraft.areas[0], latitude: 91 }],
  }).some((error) => error.includes('valid coordinates')));
  assert.ok(validateReportDraft({ ...validDraft, modules: [] }).some((error) => error.includes('module')));
  assert.ok(validateReportDraft({
    ...validDraft,
    areas: [validDraft.areas[0], { ...validDraft.areas[0], id: 'area-2' }],
  }).some((error) => error.includes('Duplicate')));
});

test('creates a report from selected areas and returns the persisted snapshot', async () => {
  let submittedPayload: Record<string, unknown> | null = null;
  globalThis.fetch = async (_input, init) => {
    submittedPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      report: { id: 'report-1', title: validDraft.title, areas: [], sections: [] },
    }), { status: 201 });
  };
  const report = await createUrbanReport(validDraft);
  assert.equal(report.id, 'report-1');
  assert.equal((submittedPayload?.areas as Array<Record<string, unknown>>)[0].selection_type, 'point');
});

test('does not send invalid reports and surfaces backend errors', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{"detail":"Report request failed"}', { status: 503 });
  };
  await assert.rejects(createUrbanReport({ ...validDraft, areas: [] }), /Select 1–5 geographic areas/);
  assert.equal(calls, 0);
  await assert.rejects(createUrbanReport(validDraft), /Report request failed/);
  assert.equal(calls, 1);
});

test('loads private report history and formats dates in Asia/Kolkata', async () => {
  let requestedUrl = '';
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response('{"reports":[],"total":0,"limit":20,"offset":0,"next_offset":null}', { status: 200 });
  };
  assert.equal((await fetchUrbanReportHistory()).total, 0);
  assert.match(requestedUrl, /\/api\/reports\?limit=20&offset=0/);
  assert.equal(formatReportDate('2026-12-02T10:00:00Z'), '02-12-2026 15:30 IST');
  assert.equal(formatReportDate('not-a-date'), 'Unavailable');
});

test('downloads only a successful PDF response', async () => {
  globalThis.fetch = async () => new Response(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), { status: 200 });
  assert.equal((await downloadUrbanReportPdf('report-1')).type, 'application/pdf');
  globalThis.fetch = async () => new Response('{"detail":"PDF unavailable"}', { status: 503 });
  await assert.rejects(downloadUrbanReportPdf('report-1'), /PDF unavailable/);
});
