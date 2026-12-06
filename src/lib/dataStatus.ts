export type ProviderResponseStatus = string;
export type ReservoirSourceStatus = 'live' | 'cached' | 'unavailable';

export const REGIONAL_MATRIX_STATUS_LABEL = 'DEMO DATA';

export function providerStatusLabel(status: ProviderResponseStatus, isMock: boolean): string {
  if (status === 'error') return 'ERROR';
  if (isMock) return 'DEMO';
  if (status === 'ok') return 'SOURCE';
  return 'NO DATA';
}

export function reservoirStatusLabel(status: ReservoirSourceStatus): string {
  if (status === 'live') return 'LIVE';
  if (status === 'cached') return 'CACHED';
  return 'UNAVAILABLE';
}

export function lightingStatusLabel(
  result: { status: string; is_mock: boolean; date_used?: string | null } | null,
  isLoading: boolean,
): string {
  if (result?.is_mock) return 'DEMO DATA';
  if (result?.status === 'no_data') return 'No data';
  if (result?.date_used) return 'NASA VIIRS';
  if (isLoading) return 'Loading';
  return 'No data';
}
