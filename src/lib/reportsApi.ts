import { API_BASE_URL, getAnonymousSessionId, requestJson, SESSION_HEADER } from './apiClient';
import type { RegionalArea } from './regionalMatrix';

export type ReportStatus = 'LIVE' | 'CACHED' | 'ESTIMATED' | 'DEMO' | 'UNAVAILABLE';
export type ReportModule =
  | 'regional_matrix'
  | 'population_density'
  | 'crime_indicators'
  | 'lighting'
  | 'construction_activity'
  | 'reservoirs'
  | 'urbanpulse';

export interface ReportMetric {
  metric_id: string;
  metric_name: string;
  value: number | null;
  unit: string;
  source: string;
  status: ReportStatus;
  observed_at: string | null;
  fetched_at: string | null;
  geographic_scope: string;
  methodology: string | null;
  limitation: string | null;
}

export interface ReportAreaResult extends Omit<RegionalArea, 'selectionType' | 'boundary'> {
  selection_type: 'point' | 'polygon';
  boundary?: GeoJSON.Polygon;
  metrics: ReportMetric[];
}

export interface ReportSection {
  module: string;
  title: string;
  status: ReportStatus;
  source: string;
  observed_at: string | null;
  fetched_at: string | null;
  geographic_scope: string;
  summary: string | null;
  limitation: string;
  items: Array<Record<string, string | number | null>>;
}

export interface UrbanReport {
  id: string;
  title: string;
  description: string;
  generated_at: string;
  area_summary: string;
  modules: ReportModule[];
  areas: ReportAreaResult[];
  sections: ReportSection[];
  summary: string;
  data_quality: Record<ReportStatus, number>;
  report_kind: string;
}

export interface ReportHistoryItem {
  id: string;
  title: string;
  area_summary: string;
  modules: ReportModule[];
  generated_at: string;
}

export interface ReportDraft {
  title: string;
  description: string;
  areas: RegionalArea[];
  modules: ReportModule[];
}

export const REPORT_MODULES: Array<{ id: ReportModule; label: string; detail: string }> = [
  { id: 'regional_matrix', label: 'Regional Matrix', detail: 'Traffic, AQI, and existing point-sample services.' },
  { id: 'population_density', label: 'Population density', detail: 'Seeded zone reference data; always marked DEMO.' },
  { id: 'crime_indicators', label: 'Crime indicators', detail: 'Seeded zone reference data; always marked DEMO.' },
  { id: 'lighting', label: 'Nighttime lighting', detail: 'Nearest stored VIIRS grid; provider or demo status is retained.' },
  { id: 'construction_activity', label: 'Construction monitoring', detail: 'Requires an existing selected polygon boundary.' },
  { id: 'reservoirs', label: 'Reservoir indicators', detail: 'Mumbai-wide snapshot; not assigned to unrelated areas.' },
  { id: 'urbanpulse', label: 'UrbanPulse civic reports', detail: 'Community submissions near the selected point(s).' },
];

export function validateReportDraft(draft: ReportDraft): string[] {
  const errors: string[] = [];
  if (!draft.title.trim() || draft.title.trim().length > 120) errors.push('Report title must contain 1–120 characters.');
  if (draft.description.trim().length > 1000) errors.push('Description must be 1000 characters or fewer.');
  if (draft.areas.length < 1 || draft.areas.length > 5) errors.push('Select 1–5 geographic areas.');
  if (draft.modules.length < 1) errors.push('Select at least one report module.');
  if (new Set(draft.modules).size !== draft.modules.length) errors.push('Each module can be selected once.');
  if (draft.areas.some((area) => !area.name.trim()
    || !Number.isFinite(area.latitude) || area.latitude < -90 || area.latitude > 90
    || !Number.isFinite(area.longitude) || area.longitude < -180 || area.longitude > 180)) {
    errors.push('Each selected area must have a name and valid coordinates.');
  }
  if (new Set(draft.areas.map((area) => `${area.latitude.toFixed(5)}:${area.longitude.toFixed(5)}`)).size !== draft.areas.length) {
    errors.push('Duplicate geographic areas are not allowed.');
  }
  return errors;
}

export function formatReportDate(value: string | null | undefined): string {
  if (!value) return 'Unavailable';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Unavailable';
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('day')}-${part('month')}-${part('year')} ${part('hour')}:${part('minute')} IST`;
}

export async function createUrbanReport(draft: ReportDraft, signal?: AbortSignal): Promise<UrbanReport> {
  const errors = validateReportDraft(draft);
  if (errors.length) throw new Error(errors[0]);
  const payload = await requestJson<{ report: UrbanReport }>('/api/reports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: draft.title.trim(),
      description: draft.description.trim() || null,
      modules: draft.modules,
      areas: draft.areas.map((area) => ({
        id: area.id,
        name: area.name,
        latitude: area.latitude,
        longitude: area.longitude,
        selection_type: area.selectionType,
        boundary: area.boundary,
      })),
    }),
    signal,
  }, { timeoutMs: 90_000 });
  return payload.report;
}

export function fetchUrbanReportHistory(signal?: AbortSignal): Promise<{
  reports: ReportHistoryItem[];
  total: number;
  next_offset: number | null;
}> {
  return requestJson('/api/reports?limit=20&offset=0', { signal });
}

export async function fetchUrbanReport(id: string, signal?: AbortSignal): Promise<UrbanReport> {
  const response = await requestJson<{ report: UrbanReport }>(`/api/reports/${encodeURIComponent(id)}`, { signal });
  return response.report;
}

export async function deleteUrbanReport(id: string, signal?: AbortSignal): Promise<void> {
  await requestJson(`/api/reports/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
}

export async function downloadUrbanReportPdf(id: string, signal?: AbortSignal): Promise<Blob> {
  const headers = new Headers();
  const sessionId = getAnonymousSessionId();
  if (sessionId) headers.set(SESSION_HEADER, sessionId);
  const response = await fetch(`${API_BASE_URL}/api/reports/${encodeURIComponent(id)}/pdf`, {
    credentials: 'include',
    headers,
    signal,
  });
  if (!response.ok) {
    let message = `Unable to download report PDF (${response.status}).`;
    try {
      const payload = await response.json() as { detail?: string };
      if (payload.detail) message = payload.detail;
    } catch {
      // Retain the safe status-based message for non-JSON error responses.
    }
    throw new Error(message);
  }
  const blob = await response.blob();
  if (blob.type !== 'application/pdf') throw new Error('The report service returned an invalid PDF response.');
  return blob;
}

