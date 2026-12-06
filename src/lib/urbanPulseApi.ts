import {
  apiUrl,
  ApiRequestError,
  getAnonymousSessionId,
  requestJson,
  SESSION_HEADER,
} from './apiClient';
import { formatDateTime } from './date';

export const PULSE_CATEGORIES = [
  { id: 'road_damage', label: 'Road Damage / Potholes', icon: 'road', color: '#f97316' },
  { id: 'traffic_congestion', label: 'Traffic Congestion', icon: 'traffic', color: '#ef4444' },
  { id: 'water_leakage', label: 'Water Leakage', icon: 'water', color: '#38bdf8' },
  { id: 'drainage_flooding', label: 'Drainage / Flooding', icon: 'flood', color: '#6366f1' },
  { id: 'garbage_waste', label: 'Garbage / Waste', icon: 'waste', color: '#84cc16' },
  { id: 'streetlight_failure', label: 'Streetlight Failure', icon: 'lighting', color: '#eab308' },
  { id: 'construction_obstruction', label: 'Construction Obstruction', icon: 'obstruction', color: '#a855f7' },
  { id: 'public_safety', label: 'Public Safety Concern', icon: 'safety', color: '#f43f5e' },
  { id: 'public_transport', label: 'Public Transport Issue', icon: 'transit', color: '#14b8a6' },
  { id: 'other_civic_issue', label: 'Other Civic Issue', icon: 'other', color: '#94a3b8' },
] as const;

export const MAX_URBANPULSE_PHOTO_BYTES = 8 * 1024 * 1024;
export const ALLOWED_URBANPULSE_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const ALLOWED_URBANPULSE_PHOTO_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'] as const;

export type PulseCategory = typeof PULSE_CATEGORIES[number]['id'];
export type PulseStatus = 'SUBMITTED' | 'UNDER_REVIEW' | 'ACKNOWLEDGED' | 'IN_PROGRESS' | 'RESOLVED' | 'REJECTED';
export type PulseSort = 'latest' | 'most_supported' | 'recently_resolved';

export interface UrbanPulseReport {
  id: string;
  title: string;
  description: string;
  category: PulseCategory;
  latitude: number;
  longitude: number;
  location_name: string | null;
  session_display_id?: string | null;
  incident_at?: string | null;
  created_at: string;
  updated_at: string;
  status: PulseStatus;
  support_count: number;
  confirmations: number;
  disagreements: number;
  replies: number;
  photo_url?: string | null;
  photo_mime_type?: string | null;
  photo_width?: number | null;
  photo_height?: number | null;
}

export interface UrbanPulseStatusEvent {
  status: PulseStatus;
  previous_status: PulseStatus | null;
  changed_at: string;
  changed_by: string;
  note: string | null;
}

export interface UrbanPulsePage {
  reports: UrbanPulseReport[];
  total: number;
  limit: number;
  offset: number;
  next_offset: number | null;
}

export interface UrbanPulseFilters {
  category?: PulseCategory | '';
  status?: PulseStatus | 'OPEN' | '';
  sort?: PulseSort;
  search?: string;
  limit?: number;
  offset?: number;
  latitude?: number;
  longitude?: number;
  radius_km?: number;
}

export interface UrbanPulseDraft {
  title: string;
  category: PulseCategory | '';
  description: string;
  latitude: number | null;
  longitude: number | null;
  location_name?: string;
  incident_at?: string;
  photo?: File | null;
}

export type UrbanPulseFeedState = 'loading' | 'error' | 'empty' | 'content';

export function urbanPulseFeedState(
  loading: boolean,
  reportCount: number,
  hasError: boolean,
): UrbanPulseFeedState {
  if (loading && reportCount === 0) return 'loading';
  if (hasError && !loading) return 'error';
  if (!loading && reportCount === 0) return 'empty';
  return 'content';
}

export function validateUrbanPulsePhoto(file: Pick<File, 'name' | 'size' | 'type'>): string | null {
  if (file.size <= 0) return 'Selected photo file is empty.';
  if (file.size > MAX_URBANPULSE_PHOTO_BYTES) return 'Photo must be 8 MB or smaller.';
  const normalizedType = file.type.trim().toLowerCase();
  const lowerName = file.name.trim().toLowerCase();
  const dotIndex = lowerName.lastIndexOf('.');
  const extension = dotIndex >= 0 ? lowerName.slice(dotIndex) : '';
  const hasAllowedType = normalizedType
    ? (ALLOWED_URBANPULSE_PHOTO_TYPES as readonly string[]).includes(normalizedType)
    : false;
  const hasAllowedExtension = extension
    ? (ALLOWED_URBANPULSE_PHOTO_EXTENSIONS as readonly string[]).includes(extension)
    : false;
  if ((normalizedType && !hasAllowedType) || (extension && !hasAllowedExtension) || (!normalizedType && !extension)) {
    return 'Only JPEG, PNG, and WebP photos are supported.';
  }
  return null;
}

export function normalizeIncidentTimestamp(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  return parsed.toISOString();
}

export function validateUrbanPulseDraft(draft: UrbanPulseDraft): string[] {
  const errors: string[] = [];
  const title = draft.title.trim();
  const description = draft.description.trim();
  if (title.length < 3 || title.length > 120) errors.push('Title must be 3–120 characters.');
  if (!draft.category || !PULSE_CATEGORIES.some(({ id }) => id === draft.category)) errors.push('Choose an issue category.');
  if (description.length < 10 || description.length > 1000) errors.push('Description must be 10–1000 characters.');
  if (
    draft.latitude === null || draft.longitude === null
    || !Number.isFinite(draft.latitude) || !Number.isFinite(draft.longitude)
    || draft.latitude < -90 || draft.latitude > 90
    || draft.longitude < -180 || draft.longitude > 180
  ) errors.push('Choose a valid issue location.');
  if (draft.incident_at?.trim()) {
    const parsed = new Date(draft.incident_at.trim());
    if (!Number.isFinite(parsed.getTime())) {
      errors.push('Choose a valid incident date and time.');
    } else if (parsed.getUTCFullYear() < 2000 || parsed.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
      errors.push('Incident date/time is outside the valid range.');
    }
  }
  if (draft.photo) {
    const photoError = validateUrbanPulsePhoto(draft.photo);
    if (photoError) errors.push(photoError);
  }
  return errors;
}

export function formatUrbanPulseDate(value: string): string {
  return formatDateTime(value);
}

export function resolveUrbanPulsePhotoUrl(photoUrl: string | null | undefined): string | null {
  if (!photoUrl) return null;
  return apiUrl(photoUrl);
}

export function filterUrbanPulseReports(
  reports: UrbanPulseReport[],
  filters: Pick<UrbanPulseFilters, 'category' | 'status' | 'search' | 'sort'>,
): UrbanPulseReport[] {
  const search = filters.search?.trim().toLocaleLowerCase() || '';
  return reports
    .filter((report) => !filters.category || report.category === filters.category)
    .filter((report) => !filters.status
      || (filters.status === 'OPEN'
        ? report.status !== 'RESOLVED' && report.status !== 'REJECTED'
        : report.status === filters.status))
    .filter((report) => !search
      || `${report.title} ${report.description}`.toLocaleLowerCase().includes(search))
    .sort((left, right) => filters.sort === 'most_supported'
      ? right.support_count - left.support_count || right.created_at.localeCompare(left.created_at)
      : filters.sort === 'recently_resolved'
        ? right.updated_at.localeCompare(left.updated_at)
        : right.created_at.localeCompare(left.created_at));
}

function queryString(filters: UrbanPulseFilters): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

export async function fetchUrbanPulse(
  filters: UrbanPulseFilters = {},
  signal?: AbortSignal,
): Promise<UrbanPulsePage> {
  return requestJson(`/api/community/reports${queryString(filters)}`, { signal });
}

function uploadReportWithProgress(
  formData: FormData,
  signal: AbortSignal | undefined,
  onProgress: (percent: number) => void,
): Promise<{ report: UrbanPulseReport; report_id?: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', apiUrl('/api/community/reports'), true);
    xhr.withCredentials = true;
    xhr.timeout = 30_000;
    const sessionId = getAnonymousSessionId();
    if (sessionId) xhr.setRequestHeader(SESSION_HEADER, sessionId);

    const onAbort = () => xhr.abort();
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException('The request was cancelled.', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };

    xhr.onload = () => {
      cleanup();
      let payload: Record<string, unknown> | undefined;
      try {
        payload = xhr.responseText ? (JSON.parse(xhr.responseText) as Record<string, unknown>) : undefined;
      } catch {
        if (xhr.status >= 200 && xhr.status < 300) {
          reject(new ApiRequestError('The API returned an invalid JSON response.', xhr.status));
          return;
        }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve(payload as unknown as { report: UrbanPulseReport; report_id?: string });
        return;
      }
      const detail = payload?.detail;
      let message = `Photo upload failed (${xhr.status}).`;
      let code: string | undefined;
      if (typeof detail === 'string') {
        message = detail;
      } else if (detail && typeof detail === 'object') {
        const record = detail as Record<string, unknown>;
        if (typeof record.message === 'string') message = record.message;
        if (typeof record.code === 'string') code = record.code;
      } else if (typeof payload?.message === 'string') {
        message = payload.message;
      }
      reject(new ApiRequestError(message, xhr.status, code));
    };

    xhr.onerror = () => {
      cleanup();
      reject(new ApiRequestError('Unable to upload photo. Check your connection or backend service.'));
    };

    xhr.ontimeout = () => {
      cleanup();
      reject(new ApiRequestError('The photo upload timed out. Please try again.'));
    };

    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('The request was cancelled.', 'AbortError'));
    };

    xhr.send(formData);
  });
}

export async function submitUrbanPulseReport(
  draft: UrbanPulseDraft,
  signal?: AbortSignal,
  onProgress?: (percent: number) => void,
): Promise<UrbanPulseReport> {
  const errors = validateUrbanPulseDraft(draft);
  if (errors.length) throw new Error(errors[0]);

  const incidentIso = normalizeIncidentTimestamp(draft.incident_at);

  if (draft.photo) {
    const formData = new FormData();
    formData.append('title', draft.title.trim());
    formData.append('category', draft.category);
    formData.append('description', draft.description.trim());
    formData.append('latitude', String(draft.latitude));
    formData.append('longitude', String(draft.longitude));
    if (draft.location_name?.trim()) {
      formData.append('location_name', draft.location_name.trim());
    }
    if (incidentIso) {
      formData.append('incident_at', incidentIso);
    }
    formData.append('photo', draft.photo);

    if (onProgress && typeof XMLHttpRequest !== 'undefined') {
      const payload = await uploadReportWithProgress(formData, signal, onProgress);
      return payload.report;
    }

    const payload = await requestJson<{ report: UrbanPulseReport }>(
      '/api/community/reports',
      {
        method: 'POST',
        body: formData,
        signal,
      },
      { timeoutMs: 30_000 },
    );
    onProgress?.(100);
    return payload.report;
  }

  const payload = await requestJson<{ report: UrbanPulseReport }>('/api/community/reports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: draft.title.trim(),
      category: draft.category,
      description: draft.description.trim(),
      latitude: draft.latitude,
      longitude: draft.longitude,
      location_name: draft.location_name?.trim() || null,
      ...(incidentIso ? { incident_at: incidentIso } : {}),
    }),
    signal,
  });
  onProgress?.(100);
  return payload.report;
}

export async function fetchUrbanPulseReport(id: string, signal?: AbortSignal): Promise<UrbanPulseReport> {
  const payload = await requestJson<{ report: UrbanPulseReport }>(
    `/api/community/reports/${encodeURIComponent(id)}`,
    { signal },
  );
  return payload.report;
}

export async function fetchUrbanPulseStatusHistory(id: string, signal?: AbortSignal): Promise<UrbanPulseStatusEvent[]> {
  const payload = await requestJson<{ history: UrbanPulseStatusEvent[] }>(
    `/api/community/reports/${encodeURIComponent(id)}/status-history`,
    { signal },
  );
  return payload.history;
}

export async function supportUrbanPulseReport(
  id: string,
  signal?: AbortSignal,
): Promise<{ status: 'recorded'; support_count: number }> {
  return requestJson(`/api/community/reports/${encodeURIComponent(id)}/support`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal,
  });
}

export async function voteUrbanPulseReport(
  id: string,
  vote: 'confirm' | 'disagree',
  signal?: AbortSignal,
): Promise<{ status: 'recorded'; confirmations: number; disagreements: number }> {
  return requestJson(`/api/community/reports/${encodeURIComponent(id)}/vote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ vote }),
    signal,
  });
}
