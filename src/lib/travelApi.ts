import { ApiRequestError, requestJson } from './apiClient';

export type TravelMode = 'car' | 'transit' | 'taxi' | 'train' | 'walking' | 'bicycle';

export interface TravelRouteResult {
  departureTime: string;
  durationWithTrafficSeconds: number;
  staticDurationSeconds: number;
  distanceMeters: number | null;
  trafficDelaySeconds: number;
  trafficClassification: 'LOW' | 'MODERATE' | 'HIGH' | 'SEVERE';
  route: { encodedPolyline?: string };
  travelMode: TravelMode;
  sourceState: 'LIVE TRAFFIC' | 'TRAFFIC-AWARE PREDICTION' | 'SCHEDULE-BASED ROUTING' | 'DEMO DATA — NOT LIVE TRAFFIC';
  provider: string;
  updatedAt: string;
  cached?: boolean;
}

export interface TravelPredictionResponse {
  best: TravelRouteResult;
  alternatives: TravelRouteResult[];
  evaluatedDates: Array<{ date: string; bestDurationSeconds: number }>;
  dataSource: string;
  updatedAt: string;
  evaluatedDepartureCount: number;
  requestCount: number;
  requestLimit: number;
}

export async function predictTravel(
  origin: string,
  destination: string,
  startDate: string,
  endDate: string,
  travelMode: TravelMode,
  signal?: AbortSignal,
): Promise<TravelPredictionResponse> {
  try {
    return await requestJson<TravelPredictionResponse>('/api/travel/predict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        origin,
        destination,
        start_date: startDate,
        end_date: endDate,
        travel_mode: travelMode,
      }),
    }, { timeoutMs: 780_000 });
  } catch (error) {
    if (error instanceof ApiRequestError && error.code === 'ROUTES_QUOTA_EXCEEDED') {
      throw new Error(`ROUTES API QUOTA REACHED — ${error.message}`);
    }
    throw error;
  }
}
