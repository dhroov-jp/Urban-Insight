import { requestJson } from './apiClient';

export interface LocationMetric {
  value: number | null;
  observed_at: string | null;
  fetched_at: string | null;
  source: string | null;
  data_status: 'LIVE' | 'CACHED' | 'ESTIMATED' | 'DEMO' | 'UNAVAILABLE' | null;
}

export interface AlertPreferences {
  traffic_enabled: boolean;
  traffic_threshold: number;
  air_quality_enabled: boolean;
  air_quality_threshold: number;
  urbanpulse_enabled: boolean;
  urbanpulse_radius_km: number;
  paused: boolean;
  updated_at: string;
}

export interface SavedLocation {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  description: string | null;
  created_at: string;
  updated_at: string;
  unread_alert_count: number;
  preferences: AlertPreferences;
  latest_metrics: {
    traffic: LocationMetric;
    air_quality: LocationMetric;
  };
}

export interface PersonalAlert {
  id: string;
  location_id: string;
  location_name: string;
  latitude: number;
  longitude: number;
  alert_type: 'traffic' | 'air_quality' | 'urbanpulse';
  title: string;
  explanation: string;
  measured_value: number | null;
  trigger_condition: string;
  source: string;
  observed_at: string | null;
  created_at: string;
  data_status: 'LIVE' | 'CACHED' | 'ESTIMATED' | 'DEMO' | 'UNAVAILABLE' | 'COMMUNITY';
  source_event_id: string | null;
  is_read: boolean;
}

export interface PersonalAlertPage {
  alerts: PersonalAlert[];
  total: number;
  unread_count: number;
  limit: number;
  offset: number;
  next_offset: number | null;
}

export interface SavedLocationDraft {
  name: string;
  latitude: number;
  longitude: number;
  description?: string;
}

export interface LocationAlertPreferencesDraft {
  traffic_enabled: boolean;
  traffic_threshold: number;
  air_quality_enabled: boolean;
  air_quality_threshold: number;
  urbanpulse_enabled: boolean;
  urbanpulse_radius_km: number;
  paused: boolean;
}

export function validateSavedLocation(draft: SavedLocationDraft): string[] {
  const errors: string[] = [];
  if (!draft.name.trim() || draft.name.trim().length > 60) errors.push('Name must contain 1–60 characters.');
  if (!Number.isFinite(draft.latitude) || draft.latitude < -90 || draft.latitude > 90) {
    errors.push('Latitude must be between -90 and 90.');
  }
  if (!Number.isFinite(draft.longitude) || draft.longitude < -180 || draft.longitude > 180) {
    errors.push('Longitude must be between -180 and 180.');
  }
  if ((draft.description?.trim().length ?? 0) > 160) errors.push('Description must be 160 characters or fewer.');
  return errors;
}

export function formatSavedLocationDate(value: string | null | undefined): string {
  if (!value) return 'Unavailable';
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return 'Unavailable';
  const parts = new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Kolkata',
  }).formatToParts(parsed);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('day')}-${part('month')}-${part('year')} ${part('hour')}:${part('minute')}`;
}

export async function fetchSavedLocations(signal?: AbortSignal): Promise<SavedLocation[]> {
  const response = await requestJson<{ locations: SavedLocation[] }>('/api/saved-locations', { signal });
  return response.locations;
}

export async function createSavedLocation(draft: SavedLocationDraft, signal?: AbortSignal): Promise<SavedLocation> {
  const errors = validateSavedLocation(draft);
  if (errors.length) throw new Error(errors[0]);
  const response = await requestJson<{ location: SavedLocation }>('/api/saved-locations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...draft, name: draft.name.trim(), description: draft.description?.trim() || null }),
    signal,
  });
  return response.location;
}

export async function renameSavedLocation(id: string, name: string, signal?: AbortSignal): Promise<SavedLocation> {
  const cleaned = name.trim();
  if (!cleaned || cleaned.length > 60) throw new Error('Name must contain 1–60 characters.');
  const response = await requestJson<{ location: SavedLocation }>(`/api/saved-locations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: cleaned }),
    signal,
  });
  return response.location;
}

export async function deleteSavedLocation(id: string, signal?: AbortSignal): Promise<void> {
  await requestJson(`/api/saved-locations/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
}

export async function saveLocationPreferences(
  id: string,
  preferences: LocationAlertPreferencesDraft,
  signal?: AbortSignal,
): Promise<SavedLocation> {
  const response = await requestJson<{ location: SavedLocation }>(
    `/api/saved-locations/${encodeURIComponent(id)}/preferences`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(preferences),
      signal,
    },
  );
  return response.location;
}

export function fetchPersonalAlerts(
  offset = 0,
  limit = 20,
  signal?: AbortSignal,
): Promise<PersonalAlertPage> {
  return requestJson(`/api/alerts?offset=${offset}&limit=${limit}`, { signal });
}

export async function markPersonalAlertRead(id: string, signal?: AbortSignal): Promise<void> {
  await requestJson(`/api/alerts/${encodeURIComponent(id)}/read`, { method: 'PATCH', signal });
}

export async function markAllPersonalAlertsRead(signal?: AbortSignal): Promise<number> {
  const response = await requestJson<{ updated: number }>('/api/alerts/read-all', { method: 'POST', signal });
  return response.updated;
}

export async function removePersonalAlert(id: string, signal?: AbortSignal): Promise<void> {
  await requestJson(`/api/alerts/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
}

export function evaluateSavedLocationAlerts(signal?: AbortSignal): Promise<{
  locations_evaluated: number;
  alerts_created: number;
  provider_failures: number;
}> {
  return requestJson('/api/alerts/evaluate', { method: 'POST', signal });
}
