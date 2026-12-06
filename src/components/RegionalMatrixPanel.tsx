import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Check,
  ChevronLeft,
  CircleHelp,
  Loader2,
  Map as MapIcon,
  MapPin,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '../lib/utils';
import { formatDateTime } from '../lib/date';
import { fetchAQI, fetchTrafficFlowTomTom } from '../lib/api';
import { checkLightingAdequacy } from '../lib/lightingApi';
import { geocodeLocation, type GeocodingResult } from '../lib/geocoding';
import {
  appendRegionalArea,
  canChartMetric,
  createRegionalAreaId,
  createRegionalMetricValue,
  createUnavailableRegionalMetric,
  MAX_REGIONAL_AREAS,
  REGIONAL_METRICS,
  removeRegionalArea,
  type RegionalArea,
  type RegionalMetricId,
  type RegionalMetricValue,
  type RegionalProviderResponse,
} from '../lib/regionalMatrix';

type SelectionMode = 'map' | 'draw' | null;
type ComparisonResults = Record<string, Partial<Record<RegionalMetricId, RegionalMetricValue>>>;

interface RegionalMatrixPanelProps {
  areas: RegionalArea[];
  onAddArea: (area: RegionalArea) => void;
  onRenameArea: (areaId: string, name: string) => void;
  onRemoveArea: (areaId: string) => void;
  onClearAreas: () => void;
  focusLayerId: string;
  selectionMode: SelectionMode;
  onPickOnMap: () => void;
  onDrawArea: () => void;
  onCancelSelection: () => void;
  selectionError: string | null;
  onClearSelectionError: () => void;
  onBack: () => void;
}

interface CachedProviderResponse {
  response: RegionalProviderResponse;
  cachedAt: number;
}

const SESSION_CACHE_MS = 60_000;

const STATUS_STYLES: Record<string, string> = {
  LIVE: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  CACHED: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  ESTIMATED: 'border-violet-400/30 bg-violet-400/10 text-violet-300',
  DEMO: 'border-amber-400/30 bg-amber-400/10 text-amber-200',
  UNAVAILABLE: 'border-rose-400/30 bg-rose-400/10 text-rose-300',
};

const FOCUS_LAYER_NAMES: Record<string, string> = {
  traffic: 'Traffic congestion',
  pollution: 'Air quality',
  population: 'Population density',
  crime: 'Crime indicators',
};

const providerRequest = (
  metricId: RegionalMetricId,
  area: RegionalArea,
  signal: AbortSignal,
): Promise<RegionalProviderResponse> => {
  if (metricId === 'traffic') return fetchTrafficFlowTomTom(area.latitude, area.longitude, signal);
  if (metricId === 'aqi') return fetchAQI(area.latitude, area.longitude, signal);
  return checkLightingAdequacy(area.latitude, area.longitude, signal);
};

export default function RegionalMatrixPanel({
  areas,
  onAddArea,
  onRenameArea,
  onRemoveArea,
  onClearAreas,
  focusLayerId,
  selectionMode,
  onPickOnMap,
  onDrawArea,
  onCancelSelection,
  selectionError,
  onClearSelectionError,
  onBack,
}: RegionalMatrixPanelProps) {
  const [selectedMetricIds, setSelectedMetricIds] = useState<RegionalMetricId[]>(['traffic', 'aqi', 'lighting']);
  const [comparisonResults, setComparisonResults] = useState<ComparisonResults>({});
  const [isComparing, setIsComparing] = useState(false);
  const [comparisonRequested, setComparisonRequested] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [searchResults, setSearchResults] = useState<GeocodingResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [comparisonNotice, setComparisonNotice] = useState<string | null>(null);
  const searchControllerRef = useRef<AbortController | null>(null);
  const comparisonControllerRef = useRef<AbortController | null>(null);
  const providerCacheRef = useRef(new Map<string, CachedProviderResponse>());

  const metricKey = [...selectedMetricIds].sort().join(',');
  const areaQueryKey = areas
    .map(area => `${area.id}:${area.latitude.toFixed(5)}:${area.longitude.toFixed(5)}:${area.selectionType}`)
    .join('|');

  useEffect(() => {
    comparisonControllerRef.current?.abort();
    comparisonControllerRef.current = null;
    setIsComparing(false);
    setComparisonResults({});
    setComparisonRequested(false);
    setComparisonNotice(null);
  }, [areaQueryKey, metricKey]);

  useEffect(() => () => {
    searchControllerRef.current?.abort();
    comparisonControllerRef.current?.abort();
  }, []);

  const comparisonAreas = useMemo(
    () => areas.map(area => ({
      ...area,
      metrics: comparisonResults[area.id] ?? {},
    })),
    [areas, comparisonResults],
  );

  const addSearchResult = (result: GeocodingResult) => {
    if (areas.length >= MAX_REGIONAL_AREAS) {
      setSearchError(`Compare up to ${MAX_REGIONAL_AREAS} areas at a time.`);
      return;
    }
    const newArea = {
      id: createRegionalAreaId(),
      name: result.displayName.split(',').slice(0, 2).join(',').trim() || result.displayName,
      latitude: result.latitude,
      longitude: result.longitude,
      selectionType: 'point' as const,
    };
    const updated = appendRegionalArea(areas, newArea);
    if (updated.length === areas.length) {
      setSearchError('That location is already in the comparison.');
      return;
    }
    onAddArea(newArea);
    setSearchText('');
    setSearchResults([]);
    setSearchError(null);
  };

  const handleSearch = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const query = searchText.trim();
    if (!query) return;
    searchControllerRef.current?.abort();
    const controller = new AbortController();
    searchControllerRef.current = controller;
    setIsSearching(true);
    setSearchError(null);
    try {
      const results = await geocodeLocation(query, controller.signal, 5);
      if (controller.signal.aborted) return;
      if (results.length === 0) {
        setSearchError('No matching places found.');
      } else {
        setSearchResults(results);
      }
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) {
        setSearchError(error instanceof Error ? error.message : 'Place search failed.');
      }
    } finally {
      if (searchControllerRef.current === controller) {
        setIsSearching(false);
      }
    }
  };

  const toggleMetric = (metricId: RegionalMetricId) => {
    onClearSelectionError();
    setSelectedMetricIds(current => current.includes(metricId)
      ? current.filter(id => id !== metricId)
      : [...current, metricId]);
  };

  const loadComparison = async () => {
    if (areas.length < 2 || selectedMetricIds.length === 0) return;
    comparisonControllerRef.current?.abort();
    const controller = new AbortController();
    comparisonControllerRef.current = controller;
    setIsComparing(true);
    setComparisonRequested(true);
    setComparisonNotice(null);
    setComparisonResults({});

    try {
      const results = await Promise.all(areas.map(async area => {
        const areaResults = await Promise.all(selectedMetricIds.map(async metricId => {
          const key = `${metricId}:${area.latitude.toFixed(5)}:${area.longitude.toFixed(5)}`;
          const cached = providerCacheRef.current.get(key);
          const now = Date.now();
          if (cached && now - cached.cachedAt < SESSION_CACHE_MS) {
            return [metricId, createRegionalMetricValue(metricId, area, cached.response, {
              cacheHit: true,
              cacheAgeSeconds: Math.floor((now - cached.cachedAt) / 1000),
            })] as const;
          }

          try {
            const response = await providerRequest(metricId, area, controller.signal);
            if (controller.signal.aborted) return [metricId, undefined] as const;
            if (response.status === 'ok' || response.status === 'demo') {
              providerCacheRef.current.set(key, { response, cachedAt: Date.now() });
            }
            return [metricId, createRegionalMetricValue(metricId, area, response)] as const;
          } catch (error) {
            if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
              return [metricId, undefined] as const;
            }
            const message = error instanceof Error ? error.message : 'Provider request failed.';
            return [metricId, createUnavailableRegionalMetric(metricId, area, message)] as const;
          }
        }));
        return [area.id, Object.fromEntries(areaResults.filter((item): item is readonly [RegionalMetricId, RegionalMetricValue] =>
          item[1] !== undefined,
        ))] as const;
      }));

      if (controller.signal.aborted) return;
      const mappedResults = Object.fromEntries(results) as ComparisonResults;
      setComparisonResults(mappedResults);
      const unavailableCount = Object.values(mappedResults)
        .flatMap(result => Object.values(result))
        .filter(result => result?.status === 'UNAVAILABLE').length;
      if (unavailableCount > 0) {
        setComparisonNotice(`${unavailableCount} selected measurement${unavailableCount === 1 ? '' : 's'} unavailable. Check the source details in the table; missing measurements are not treated as zero.`);
      }
    } finally {
      if (comparisonControllerRef.current === controller) {
        comparisonControllerRef.current = null;
        setIsComparing(false);
      }
    }
  };

  const chartMetrics = REGIONAL_METRICS.filter(metric => {
    const values = comparisonAreas
      .map(area => area.metrics[metric.id])
      .filter((value): value is RegionalMetricValue => Boolean(value));
    return comparisonRequested && values.length === areas.length && canChartMetric(metric.id, values);
  });

  if (selectionMode) {
    return (
      <div className="fixed inset-0 z-[60] pointer-events-none">
        <div className="pointer-events-auto absolute top-24 left-1/2 -translate-x-1/2 glass rounded-2xl border-emerald-400/30 bg-[#07100d]/95 px-5 py-4 shadow-2xl max-w-[calc(100vw-2rem)]">
          <div className="flex items-start gap-3">
            {selectionMode === 'map' ? <MapPin className="mt-0.5 h-5 w-5 text-emerald-300" /> : <MapIcon className="mt-0.5 h-5 w-5 text-emerald-300" />}
            <div className="min-w-0">
              <p className="text-xs font-black uppercase tracking-widest text-emerald-200">
                {selectionMode === 'map' ? 'Select an area point' : 'Draw an area boundary'}
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-white/60">
                {selectionMode === 'map'
                  ? 'Click the map to add a point sample. You can rename it after selection.'
                  : 'Use the map toolbar to draw a polygon or rectangle; values are sampled at its centroid.'}
              </p>
              {selectionError && <p className="mt-2 text-[11px] text-rose-300">{selectionError}</p>}
            </div>
            <button
              type="button"
              onClick={onCancelSelection}
              className="rounded-lg p-2 text-white/60 hover:bg-white/10 hover:text-white"
              aria-label="Cancel area selection"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <section className="relative z-10 h-full overflow-y-auto custom-scrollbar px-3 py-5 pb-28 sm:px-6 sm:py-7 sm:pb-28 lg:px-10 lg:pb-28">
      <div className="mx-auto max-w-[1500px] space-y-5">
        <header className="flex flex-wrap items-center gap-4">
          <button
            type="button"
            onClick={onBack}
            className="glass rounded-xl border-white/10 p-3 hover:bg-white/10"
            aria-label="Back to modules"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0 flex-1">
            <p className="text-[9px] font-black uppercase tracking-[0.35em] text-emerald-300/70">Regional Intelligence Matrix</p>
            <h1 className="mt-1 text-2xl font-black uppercase italic tracking-tight sm:text-4xl">Area comparison</h1>
          </div>
          <div className="rounded-full border border-white/10 bg-black/50 px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-white/60">
            Focus: {FOCUS_LAYER_NAMES[focusLayerId] ?? 'Urban indicators'}
          </div>
        </header>

        {focusLayerId === 'population' || focusLayerId === 'crime' ? (
          <div className="glass rounded-xl border-amber-400/20 bg-black/45 px-4 py-3 text-xs text-amber-100/75">
            {FOCUS_LAYER_NAMES[focusLayerId]} has no comparable live provider feed in this view.
          </div>
        ) : null}

        <div className="grid gap-5 xl:grid-cols-[minmax(280px,0.8fr)_minmax(0,1.5fr)]">
          <section className="glass space-y-4 rounded-2xl border-white/10 p-4 sm:p-5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-black uppercase tracking-widest">Compare areas</h2>
                <p className="mt-1 text-[10px] text-white/45">Add 2–{MAX_REGIONAL_AREAS} locations</p>
              </div>
              <span className="rounded-full bg-white/5 px-3 py-1 text-xs font-bold text-white/70">{areas.length}/{MAX_REGIONAL_AREAS}</span>
            </div>

            <form onSubmit={handleSearch} className="space-y-2">
              <label htmlFor="regional-place-search" className="text-[9px] font-bold uppercase tracking-widest text-white/50">Search a place</label>
              <div className="flex gap-2">
                <div className="relative min-w-0 flex-1">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35" />
                  <input
                    id="regional-place-search"
                    value={searchText}
                    onChange={event => {
                      setSearchText(event.target.value);
                      setSearchError(null);
                    }}
                    placeholder="Search with existing geocoder"
                    className="w-full rounded-xl border border-white/10 bg-black/35 py-3 pl-10 pr-3 text-xs text-white outline-none placeholder:text-white/25 focus:border-emerald-400/40"
                  />
                </div>
                <button
                  type="submit"
                  disabled={isSearching || areas.length >= MAX_REGIONAL_AREAS}
                  className="rounded-xl border border-white/10 bg-white/5 px-3 text-white/75 hover:bg-white/10 disabled:opacity-40"
                  aria-label="Search places"
                >
                  {isSearching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                </button>
              </div>
            </form>

            {searchError && <p className="text-xs text-rose-300">{searchError}</p>}
            {searchResults.length > 0 && (
              <ul className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-white/10 bg-black/55 p-2">
                {searchResults.map(result => (
                  <li key={result.placeId}>
                    <button
                      type="button"
                      onClick={() => addSearchResult(result)}
                      className="w-full rounded-lg px-3 py-2 text-left text-xs text-white/75 hover:bg-white/10"
                    >
                      {result.displayName}
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {selectionError && (
              <div className="flex items-start justify-between gap-2 rounded-xl border border-rose-400/20 bg-rose-400/5 px-3 py-2 text-xs text-rose-200">
                <span>{selectionError}</span>
                <button type="button" onClick={onClearSelectionError} aria-label="Dismiss selection error"><X className="h-4 w-4" /></button>
              </div>
            )}

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={onPickOnMap}
                disabled={areas.length >= MAX_REGIONAL_AREAS}
                className="flex items-center justify-center gap-2 rounded-xl border border-emerald-400/25 bg-emerald-400/10 px-3 py-3 text-[10px] font-black uppercase tracking-wider text-emerald-200 hover:bg-emerald-400/15 disabled:opacity-40"
              >
                <MapPin className="h-4 w-4" /> Pick on map
              </button>
              <button
                type="button"
                onClick={onDrawArea}
                disabled={areas.length >= MAX_REGIONAL_AREAS}
                className="flex items-center justify-center gap-2 rounded-xl border border-sky-400/25 bg-sky-400/10 px-3 py-3 text-[10px] font-black uppercase tracking-wider text-sky-200 hover:bg-sky-400/15 disabled:opacity-40"
              >
                <MapIcon className="h-4 w-4" /> Draw polygon
              </button>
            </div>

            <div className="space-y-2">
              {areas.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/15 px-4 py-6 text-center text-xs text-white/40">
                  <MapPin className="mx-auto mb-2 h-5 w-5" />
                  Select map points, draw areas, or search for places.
                </div>
              ) : areas.map((area, index) => (
                <div key={area.id} className="flex items-start gap-3 rounded-xl border border-white/10 bg-black/25 p-3">
                  <span className="mt-2 h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: ['#34d399', '#60a5fa', '#fbbf24', '#f472b6', '#a78bfa'][index] }} />
                  <div className="min-w-0 flex-1">
                    <label className="mb-1 flex items-center gap-1 text-[8px] font-bold uppercase tracking-widest text-white/40">
                      <Pencil className="h-3 w-3" /> Area name
                    </label>
                    <input
                      aria-label={`Rename ${area.name}`}
                      value={area.name}
                      maxLength={60}
                      onChange={event => onRenameArea(area.id, event.target.value)}
                      className="w-full border-b border-white/10 bg-transparent pb-1 text-sm font-bold text-white outline-none focus:border-emerald-400/50"
                    />
                    <p className="mt-1 truncate text-[9px] text-white/35">
                      {area.selectionType === 'polygon' ? 'Polygon centroid' : 'Selected point'} · {area.latitude.toFixed(5)}, {area.longitude.toFixed(5)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRemoveArea(area.id)}
                    aria-label={`Remove ${area.name}`}
                    className="mt-2 rounded-lg p-2 text-white/40 hover:bg-rose-400/10 hover:text-rose-200"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>

            <div className="space-y-2 border-t border-white/10 pt-4">
              <p className="text-[9px] font-black uppercase tracking-widest text-white/55">Metrics</p>
              {REGIONAL_METRICS.map(metric => (
                <label key={metric.id} className="flex cursor-pointer items-start gap-3 rounded-xl px-2 py-2 hover:bg-white/5">
                  <input
                    type="checkbox"
                    checked={selectedMetricIds.includes(metric.id)}
                    onChange={() => toggleMetric(metric.id)}
                    className="mt-0.5 accent-emerald-400"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-bold text-white/80">{metric.name}</span>
                    <span className="block text-[9px] text-white/35">{metric.source} · {metric.unit}</span>
                  </span>
                </label>
              ))}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void loadComparison()}
                disabled={areas.length < 2 || selectedMetricIds.length === 0 || isComparing}
                className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-400 px-4 py-3 text-xs font-black uppercase tracking-wider text-black transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isComparing ? <Loader2 className="h-4 w-4 animate-spin" /> : comparisonRequested ? <RefreshCw className="h-4 w-4" /> : <BarChart3 className="h-4 w-4" />}
                {isComparing ? 'Loading measurements' : comparisonRequested ? 'Refresh comparison' : 'Compare areas'}
              </button>
              <button
                type="button"
                onClick={onClearAreas}
                disabled={areas.length === 0}
                className="rounded-xl border border-white/10 px-3 text-white/50 hover:bg-white/5 hover:text-white disabled:opacity-30"
                aria-label="Clear all comparison areas"
                title="Clear comparison"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {areas.length < 2 && <p className="text-[10px] text-white/40">Add at least two areas to run a comparison.</p>}
            {selectedMetricIds.length === 0 && <p className="text-[10px] text-rose-200">Select at least one metric.</p>}
          </section>

          <section className="glass min-w-0 space-y-4 rounded-2xl border-white/10 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-black uppercase tracking-widest">Comparison matrix</h2>
                <p className="mt-1 text-[10px] text-white/45">Provider, source time, and status are shown per measurement.</p>
              </div>
              {comparisonRequested && !isComparing && (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/20 bg-emerald-400/5 px-3 py-1 text-[9px] font-bold uppercase tracking-wider text-emerald-200">
                  <Check className="h-3 w-3" /> Request complete
                </span>
              )}
            </div>

            {comparisonNotice && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-400/5 px-3 py-2 text-xs text-amber-100/80">
                <CircleHelp className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{comparisonNotice}</span>
              </div>
            )}

            {isComparing ? (
              <div className="flex min-h-56 flex-col items-center justify-center gap-3 text-center text-xs text-white/50">
                <Loader2 className="h-6 w-6 animate-spin text-emerald-300" />
                Fetching selected provider readings. You can change areas or metrics to cancel this request.
              </div>
            ) : areas.length === 0 ? (
              <div className="flex min-h-56 flex-col items-center justify-center gap-3 text-center text-xs text-white/45">
                <MapIcon className="h-7 w-7 text-white/25" />
                Add areas to see a transparent, source-labelled comparison.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-white/10">
                <table className="w-full min-w-[720px] border-collapse text-left">
                  <thead className="bg-white/5">
                    <tr>
                      <th className="sticky left-0 z-10 min-w-44 border-b border-white/10 bg-[#0a100e] p-3 text-[9px] font-black uppercase tracking-widest text-white/45">Metric</th>
                      {areas.map(area => (
                        <th key={area.id} className="min-w-56 border-b border-white/10 p-3 align-top">
                          <span className="block text-xs font-black text-white">{area.name || 'Unnamed area'}</span>
                          <span className="mt-1 block text-[9px] font-normal text-white/35">{area.selectionType === 'polygon' ? 'Centroid sample' : 'Map point'}</span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {REGIONAL_METRICS.filter(metric => selectedMetricIds.includes(metric.id)).map(metric => (
                      <tr key={metric.id} className="align-top">
                        <th className="sticky left-0 z-10 border-b border-white/10 bg-[#0a100e] p-3 text-xs font-bold text-white/80">
                          {metric.name}
                          <span className="mt-1 block text-[9px] font-normal text-white/35">{metric.unit}</span>
                        </th>
                        {comparisonAreas.map(area => {
                          const result = area.metrics[metric.id];
                          return (
                            <td key={area.id} className="border-b border-white/10 p-3">
                              {!comparisonRequested ? (
                                <span className="text-xs text-white/30">Not compared</span>
                              ) : !result ? (
                                <span className="text-xs text-white/30">{isComparing ? 'Loading…' : 'Unavailable'}</span>
                              ) : (
                                <MetricCell metric={result} />
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {chartMetrics.length > 0 && (
              <div className="grid gap-3 md:grid-cols-2">
                {chartMetrics.map(metric => {
                  const values = comparisonAreas
                    .map(area => ({ name: area.name || 'Unnamed area', value: area.metrics[metric.id]?.value ?? null }))
                    .filter((item): item is { name: string; value: number } => item.value !== null);
                  const max = Math.max(...values.map(item => item.value), 1);
                  return (
                    <div key={metric.id} className="rounded-xl border border-white/10 bg-black/20 p-4">
                      <p className="mb-3 text-[9px] font-black uppercase tracking-widest text-white/50">{metric.name} · compatible window</p>
                      <div className="space-y-3">
                        {values.map(item => (
                          <div key={item.name} className="grid grid-cols-[minmax(70px,0.7fr)_minmax(80px,1fr)_auto] items-center gap-2 text-[10px]">
                            <span className="truncate text-white/65">{item.name}</span>
                            <span className="h-2 overflow-hidden rounded-full bg-white/5">
                              <span className="block h-full rounded-full bg-emerald-300/80" style={{ width: `${Math.max(1, item.value / max * 100)}%` }} />
                            </span>
                            <span className="font-bold text-white/80">{item.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="rounded-xl border border-white/5 bg-black/20 px-3 py-3 text-[10px] leading-relaxed text-white/45">
              Traffic values use the same normalized speed ratio. AQI values are sourced from the nearest station and its own observation time. Cross-area charts are withheld for demo, unavailable, stale, or incompatible measurements. No historical trend is generated.
            </div>
          </section>
        </div>
      </div>
    </section>
  );
}

function MetricCell({ metric }: { metric: RegionalMetricValue }) {
  const observed = metric.observed_at ? formatDateTime(metric.observed_at) : 'Not provided';
  const fetched = metric.fetched_at ? formatDateTime(metric.fetched_at) : 'Not provided';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className={cn(
          'text-xl font-black tracking-tight',
          metric.status === 'UNAVAILABLE' ? 'text-rose-200' : 'text-white',
        )}>
          {metric.value === null ? 'Unavailable' : metric.value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
        </span>
        {metric.value !== null && <span className="text-[9px] text-white/45">{metric.unit}</span>}
      </div>
      {metric.status !== 'DEMO' && (
        <span className={cn('inline-flex rounded-full border px-2 py-1 text-[8px] font-black uppercase tracking-wider', STATUS_STYLES[metric.status])}>
          {metric.status}
        </span>
      )}
      <div className="space-y-1 text-[9px] leading-relaxed text-white/45">
        <p><span className="text-white/65">Source:</span> {metric.source}</p>
        <p><span className="text-white/65">Observed:</span> {observed}</p>
        <p><span className="text-white/65">API fetched:</span> {fetched}</p>
        {metric.cache_age_seconds !== null && <p><span className="text-white/65">Session cache age:</span> {metric.cache_age_seconds}s</p>}
        <p><span className="text-white/65">Scope:</span> {metric.geographic_scope}</p>
        {metric.quality_notes && <p>{metric.quality_notes}</p>}
        {metric.methodology && <p className="text-white/35">{metric.methodology}</p>}
      </div>
    </div>
  );
}
