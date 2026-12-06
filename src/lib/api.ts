// Real-time API integrations for urban data from backend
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

// Air Quality API (WAQI) via backend
export async function fetchAQI(lat: number, lng: number, signal?: AbortSignal): Promise<BackendAQIResponse> {
  return requestJson(`/api/urban/aqi?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`, { signal });
}

// Traffic Congestion API (TomTom) via backend
export async function fetchTrafficFlowTomTom(lat: number, lng: number, signal?: AbortSignal): Promise<BackendTrafficResponse> {
  return requestJson(`/api/urban/traffic?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`, { signal });
}

// Static Layers (Population density, Crime hotspots) via database
export async function fetchStaticLayers(lat: number, lng: number, signal?: AbortSignal): Promise<StaticLayersResponse> {
  return requestJson(
    `/api/urban/static-layers?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
    { signal },
  );
}

// Mock population density (using known Mumbai reference data)
export const POPULATION_DENSITY_REFERENCE: Record<string, number> = {
  'Dharavi': 300000,
  'Bandra': 40000,
  'Andheri': 35000,
  'Powai': 12000,
  'Colaba': 18000,
  'Kurla': 28000,
  'Dadar': 45000,
  'Fort': 22000,
  'Mahim': 25000,
  'Sion': 32000,
  'Saki Naka': 24000,
  'Mankhurd': 15000,
  'Govandi': 18000,
  'Santacruz': 20000,
  'Goregaon': 16000,
  'Wadala': 19000,
  'IIT Bombay': 5000,
  'Powai Lake': 2000,
  'Carter Road': 8000,
  'BKC': 50000,
  'MIDC': 35000,
  'Gateway Area': 45000,
  'Chunabhatti': 28000,
};
