import { requestJson } from './apiClient';

export interface BackendAQIResponse {
  status: string;
  aqi: number;
  station_name: string;
  distance_km: number;
  is_mock: boolean;
  source: string;
  observed_at: string | null;
  fetched_at: string;
  message?: string;
}

export interface BackendTrafficResponse {
  status: string;
  congestion_percentage: number;
  current_speed: number;
  free_flow_speed: number;
  road_name: string;
  is_mock: boolean;
  source: string;
  observed_at: string | null;
  fetched_at: string;
  message?: string;
}

export interface StaticLayersResponse {
  status: string;
  zone_name: string;
  population_density_2020: number;
  annual_crime_rate_2025: number;
  message?: string;
}

export async function fetchAQI(lat: number, lng: number, signal?: AbortSignal): Promise<BackendAQIResponse> {
  return requestJson(`/api/urban/aqi?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`, { signal });
}

export async function fetchTrafficFlowTomTom(lat: number, lng: number, signal?: AbortSignal): Promise<BackendTrafficResponse> {
  return requestJson(`/api/urban/traffic?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`, { signal });
}

export async function fetchStaticLayers(lat: number, lng: number, signal?: AbortSignal): Promise<StaticLayersResponse> {
  return requestJson(
    `/api/urban/static-layers?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
    { signal },
  );
}
