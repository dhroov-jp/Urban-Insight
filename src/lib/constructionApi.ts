import { ApiRequestError, apiUrl, requestJson } from './apiClient';

export interface DateRangeOptions {
  lookback_days?: number;
  baseline_offset_days?: number;
  baseline_window_days?: number;
  max_cloud_cover?: number;
}

export interface SceneInfo {
  date: string;
  cloud_cover: number;
  scene_id: string;
}

export interface ChangeStats {
  change_area_m2: number;
  change_area_pct_of_aoi: number;
  mean_ndbi_change: number;
  max_ndbi_change: number;
  polygon_count: number;
}

export interface ConstructionCheckResponse {
  aoi_hash: string;
  cached: boolean;
  status: 'ok' | 'no_scenes_found';
  score: number;
  change_geojson: GeoJSON.FeatureCollection;
  stats?: ChangeStats;
  before_scene?: SceneInfo;
  after_scene?: SceneInfo;
  before_thumbnail_url?: string;
  after_thumbnail_url?: string;
  message?: string;
}

export interface ConstructionCheckOptions {
  dateRange?: DateRangeOptions;
  ndbiChangeThreshold?: number;
  forceRefresh?: boolean;
}

export class ConstructionApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ConstructionApiError';
    this.status = status;
  }
}

export async function checkConstructionActivity(
  aoi: GeoJSON.Polygon | [number, number, number, number],
  options: ConstructionCheckOptions = {},
  signal?: AbortSignal,
): Promise<ConstructionCheckResponse> {
  try {
    return await requestJson<ConstructionCheckResponse>('/api/construction/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        aoi,
        date_range: options.dateRange,
        ndbi_change_threshold: options.ndbiChangeThreshold,
        force_refresh: options.forceRefresh ?? false,
      }),
    }, { timeoutMs: 120_000 });
  } catch (error) {
    if (error instanceof ConstructionApiError) throw error;
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new ConstructionApiError(
      error instanceof Error ? error.message : 'Could not reach the construction monitoring service.',
      error instanceof ApiRequestError ? error.status : undefined,
    );
  }
}

export function resolveThumbnailUrl(path?: string): string | undefined {
  if (!path) return undefined;
  if (path.startsWith('http')) return path;
  return apiUrl(path);
}
