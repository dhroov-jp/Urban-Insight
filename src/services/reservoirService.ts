import { requestJson } from '../lib/apiClient';

export type ReservoirSourceStatus = 'live' | 'cached' | 'unavailable';

export interface ReservoirReading {
  reservoirName: string;
  storageML: number;
  capacityML: number;
  percentage: number;
  waterLevel: number | null;
  rainfall24h: number | null;
  rainfallSeason: number | null;
  change24h: number | null;
  status: 'Healthy' | 'Moderate' | 'Watch' | 'Critical';
  lastUpdated: string;
  latitude: number;
  longitude: number;
  sourceUrl: string;
}

export interface ReservoirSummary {
  source: string;
  sourceUrl: string;
  sourceStatus: ReservoirSourceStatus;
  error: string | null;
  lastUpdated: string | null;
  daysSinceUpdate: number;
  dailyDemandML: number;
  totalUsefulStorageML: number;
  totalUsefulCapacityML: number;
  overallUsefulStoragePercent: number;
  daysOfSupply: number;
  readings: ReservoirReading[];
}

export interface HistoricalReading {
  date: string;
  percent_stock: number;
  content_ml: number;
  rainfall_mm_24hr: number;
}

export interface OverflowEvent {
  lake_name: string;
  year: number;
  overflow_date: string;
}

export function fetchLatestReservoirData(signal?: AbortSignal): Promise<ReservoirSummary> {
  return requestJson<ReservoirSummary>('/api/reservoirs/current', { signal });
}

export function fetchReservoirHistory(lake?: string, days = 90, signal?: AbortSignal): Promise<HistoricalReading[]> {
  const url = lake
    ? `/api/reservoirs/history?lake=${encodeURIComponent(lake)}&days=${days}`
    : `/api/reservoirs/history?days=${days}`;
  return requestJson<HistoricalReading[]>(url, { signal });
}

export function fetchOverflowEvents(lake?: string, signal?: AbortSignal): Promise<OverflowEvent[]> {
  const url = lake
    ? `/api/reservoirs/overflow-events?lake=${encodeURIComponent(lake)}`
    : '/api/reservoirs/overflow-events';
  return requestJson<OverflowEvent[]>(url, { signal });
}

export function refreshReservoirData(signal?: AbortSignal): Promise<{ status: string; message: string; data: ReservoirSummary }> {
  return requestJson('/api/reservoirs/scrape', { method: 'POST', signal }, { timeoutMs: 90_000 });
}
