import { requestJson } from './apiClient';

export type LightingClassification = 'Normally lit' | 'Dimmer than usual' | 'Chronically under-lit' | 'Not evaluated - natural area';

export interface LightingCheckResponse {
  status: 'ok' | 'demo' | 'no_data';
  classification: LightingClassification;
  date_used?: string;
  radiance_value?: number;
  baseline_average?: number;
  is_baseline_seeded?: boolean;
  is_mock: boolean;
  source: string;
  fetched_at?: string;
  history?: Array<{
    date: string;
    radiance: number;
    is_seeded: boolean;
  }>;
  message: string;
}

export class LightingApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LightingApiError';
  }
}

export async function checkLightingAdequacy(
  lat: number,
  lng: number,
  signal?: AbortSignal,
): Promise<LightingCheckResponse> {
  try {
    return await requestJson(
      `/api/lighting/check?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
      { signal },
    );
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new LightingApiError(error instanceof Error ? error.message : 'Failed to check lighting activity.');
  }
}
