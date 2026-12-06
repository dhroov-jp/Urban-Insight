export function selectionRequestKey(latitude: number, longitude: number): string {
  return `${latitude},${longitude}`;
}

export function isLatestSelectionRequest(
  requestKey: string,
  selectedKey: string | null,
  signal: AbortSignal,
): boolean {
  return !signal.aborted && requestKey === selectedKey;
}
