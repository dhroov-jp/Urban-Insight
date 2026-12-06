import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ArrowLeft,
  BarChart3,
  Download,
  FileText,
  Loader2,
  MapPin,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '../lib/utils';
import type { RegionalArea } from '../lib/regionalMatrix';
import {
  createUrbanReport,
  deleteUrbanReport,
  downloadUrbanReportPdf,
  fetchUrbanReport,
  fetchUrbanReportHistory,
  formatReportDate,
  REPORT_MODULES,
  validateReportDraft,
  type ReportDraft,
  type ReportHistoryItem,
  type ReportModule,
  type ReportStatus,
  type UrbanReport,
} from '../lib/reportsApi';

interface Props {
  open: boolean;
  onClose: () => void;
  availableAreas: RegionalArea[];
  mapPoint: RegionalArea | null;
  onRequestMapPick: () => void;
  onMapPointConsumed: () => void;
}

const STATUS_TONE: Record<ReportStatus, string> = {
  LIVE: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  CACHED: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  ESTIMATED: 'border-violet-400/30 bg-violet-400/10 text-violet-300',
  DEMO: 'border-amber-400/30 bg-amber-400/10 text-amber-200',
  UNAVAILABLE: 'border-rose-400/30 bg-rose-400/10 text-rose-300',
};

const emptyDraft = (): ReportDraft => ({
  title: '',
  description: '',
  areas: [],
  modules: ['regional_matrix'],
});

export default function ReportsPanel({
  open,
  onClose,
  availableAreas,
  mapPoint,
  onRequestMapPick,
  onMapPointConsumed,
}: Props) {
  const [draft, setDraft] = useState<ReportDraft>(emptyDraft);
  const [selectedAreaIds, setSelectedAreaIds] = useState<string[]>([]);
  const [history, setHistory] = useState<ReportHistoryItem[]>([]);
  const [report, setReport] = useState<UrbanReport | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [screen, setScreen] = useState<'configure' | 'preview'>('configure');
  const [mapArea, setMapArea] = useState<RegionalArea | null>(null);

  const selectedAreas = useMemo(() => {
    const areas = [...availableAreas, ...(mapArea ? [mapArea] : [])];
    return selectedAreaIds.flatMap((id) => {
      const area = areas.find((entry) => entry.id === id);
      return area ? [area] : [];
    });
  }, [availableAreas, mapArea, selectedAreaIds]);

  const refreshHistory = useCallback(async (signal?: AbortSignal) => {
    setHistoryLoading(true);
    try {
      const result = await fetchUrbanReportHistory(signal);
      setHistory(result.reports);
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
        setError(reason instanceof Error ? reason.message : 'Unable to load report history.');
      }
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    void refreshHistory(controller.signal);
    return () => controller.abort();
  }, [open, refreshHistory]);

  useEffect(() => {
    if (!mapPoint) return;
    setMapArea(mapPoint);
    setSelectedAreaIds((current) => current.includes(mapPoint.id) || current.length >= 5
      ? current
      : [...current, mapPoint.id]);
    setScreen('configure');
    setReport(null);
    setError(null);
    onMapPointConsumed();
  }, [mapPoint, onMapPointConsumed]);

  useEffect(() => {
    if (!open) return;
    const availableIds = new Set([...availableAreas, ...(mapArea ? [mapArea] : [])].map((area) => area.id));
    setSelectedAreaIds((current) => current.filter((id) => availableIds.has(id)));
  }, [availableAreas, mapArea, open]);

  const toggleArea = (area: RegionalArea) => {
    setSelectedAreaIds((current) => current.includes(area.id)
      ? current.filter((id) => id !== area.id)
      : current.length < 5 ? [...current, area.id] : current);
    setError(null);
  };

  const toggleModule = (module: ReportModule) => {
    setDraft((current) => ({
      ...current,
      modules: current.modules.includes(module)
        ? current.modules.filter((value) => value !== module)
        : [...current.modules, module],
    }));
  };

  const generate = async (event: FormEvent) => {
    event.preventDefault();
    const nextDraft = { ...draft, areas: selectedAreas };
    const errors = validateReportDraft(nextDraft);
    if (errors.length) {
      setError(errors[0]);
      return;
    }
    const controller = new AbortController();
    setGenerating(true);
    setError(null);
    setNotice(null);
    setReport(null);
    try {
      const generated = await createUrbanReport(nextDraft, controller.signal);
      setReport(generated);
      setScreen('preview');
      setNotice('Report generated from the returned data snapshot.');
      await refreshHistory();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to generate this report.');
    } finally {
      setGenerating(false);
    }
  };

  const openHistory = async (item: ReportHistoryItem) => {
    setError(null);
    try {
      const previous = await fetchUrbanReport(item.id);
      setReport(previous);
      setScreen('preview');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to open this report.');
    }
  };

  const download = async (target: UrbanReport) => {
    setDownloading(true);
    setError(null);
    try {
      const blob = await downloadUrbanReportPdf(target.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `urbaninsight-report-${target.id.slice(0, 8)}.pdf`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to download this report.');
    } finally {
      setDownloading(false);
    }
  };

  const remove = async (item: ReportHistoryItem) => {
    if (!window.confirm(`Delete "${item.title}" from this browser session's report history?`)) return;
    try {
      await deleteUrbanReport(item.id);
      setHistory((current) => current.filter((entry) => entry.id !== item.id));
      if (report?.id === item.id) {
        setReport(null);
        setScreen('configure');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to delete this report.');
    }
  };

  if (!open) return null;

  const allAreas = [...availableAreas, ...(mapArea ? [mapArea] : [])];

  return (
    <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/75 p-0 backdrop-blur-sm sm:p-5" role="dialog" aria-modal="true" aria-label="Reports and analytics">
      <section className="glass flex h-full w-full max-w-6xl flex-col overflow-hidden border-white/10 bg-[#07100f]/95 shadow-2xl sm:rounded-[2rem]">
        <header className="flex items-start justify-between gap-4 border-b border-white/10 px-5 py-5 sm:px-7">
          <div className="flex items-start gap-3">
            {screen === 'preview' && (
              <button type="button" onClick={() => setScreen('configure')} aria-label="Back to report configuration" className="mt-1 rounded-xl border border-white/10 p-2 text-white/55 hover:bg-white/10">
                <ArrowLeft className="h-4 w-4" />
              </button>
            )}
            <div>
              <p className="text-[9px] font-black uppercase tracking-[0.3em] text-emerald-300">Data-grounded urban analysis</p>
              <h2 className="mt-1 text-2xl font-black italic uppercase tracking-tight">Reports <span className="text-emerald-400">& analytics</span></h2>
              <p className="mt-1 text-[10px] text-white/40">Reports are analytical snapshots, not official government documents. Sharing links are not enabled.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close reports" className="rounded-xl border border-white/10 p-2 text-white/55 hover:bg-white/10 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </header>

        {(error || notice) && (
          <div className={cn('mx-5 mt-4 rounded-xl border px-4 py-3 text-xs sm:mx-7', error ? 'border-rose-400/20 bg-rose-400/10 text-rose-200' : 'border-emerald-400/20 bg-emerald-400/10 text-emerald-200')}>
            {error ?? notice}
            {error && <button type="button" onClick={() => setError(null)} aria-label="Dismiss error" className="float-right"><X className="h-4 w-4" /></button>}
          </div>
        )}

        {screen === 'configure' ? (
          <div className="grid min-h-0 flex-1 overflow-y-auto lg:grid-cols-[minmax(0,1.4fr)_minmax(280px,.8fr)]">
            <form onSubmit={generate} className="space-y-5 border-b border-white/10 p-5 sm:p-7 lg:border-b-0 lg:border-r">
              <div>
                <p className="mb-2 text-[9px] font-black uppercase tracking-widest text-white/45">Report configuration</p>
                <input required maxLength={120} value={draft.title} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} placeholder="Report title" className="w-full rounded-xl border border-white/10 bg-black/30 px-4 py-3 text-sm font-bold outline-none focus:border-emerald-400/40" />
                <textarea maxLength={1000} value={draft.description} onChange={(event) => setDraft((current) => ({ ...current, description: event.target.value }))} placeholder="Optional context (max 1000 characters)" rows={2} className="mt-3 w-full resize-y rounded-xl border border-white/10 bg-black/30 px-4 py-3 text-xs outline-none focus:border-emerald-400/40" />
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <p className="text-[9px] font-black uppercase tracking-widest text-white/45">Geographic areas ({selectedAreas.length}/5)</p>
                  <button type="button" onClick={onRequestMapPick} disabled={selectedAreas.length >= 5} className="flex items-center gap-1 rounded-lg border border-white/10 px-3 py-2 text-[8px] font-black uppercase tracking-widest text-white/60 hover:bg-white/10 disabled:opacity-40">
                    <MapPin className="h-3.5 w-3.5" /> Pick point on map
                  </button>
                </div>
                {allAreas.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-white/10 p-4 text-xs text-white/40">Select points or polygons in Regional Matrix, or pick a point on the map.</div>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {allAreas.map((area) => (
                      <label key={area.id} className={cn('flex cursor-pointer items-start gap-3 rounded-xl border p-3', selectedAreaIds.includes(area.id) ? 'border-emerald-400/30 bg-emerald-400/[0.06]' : 'border-white/10 bg-white/[0.02]')}>
                        <input type="checkbox" checked={selectedAreaIds.includes(area.id)} onChange={() => toggleArea(area)} />
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-bold">{area.name}</span>
                          <span className="mt-1 block text-[9px] text-white/35">{area.selectionType} · {area.latitude.toFixed(5)}, {area.longitude.toFixed(5)}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <p className="mb-2 text-[9px] font-black uppercase tracking-widest text-white/45">Include modules and metrics</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {REPORT_MODULES.map((module) => (
                    <label key={module.id} className={cn('flex cursor-pointer items-start gap-3 rounded-xl border p-3', draft.modules.includes(module.id) ? 'border-sky-400/25 bg-sky-400/[0.04]' : 'border-white/10 bg-white/[0.02]')}>
                      <input type="checkbox" checked={draft.modules.includes(module.id)} onChange={() => toggleModule(module.id)} />
                      <span>
                        <span className="block text-[10px] font-bold text-white/80">{module.label}</span>
                        <span className="mt-1 block text-[9px] leading-relaxed text-white/35">{module.detail}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4">
                <p className="max-w-md text-[9px] leading-relaxed text-white/35">Uses latest valid observations. No synthetic time series are created; current services do not provide comparable history for every metric.</p>
                <button type="submit" disabled={generating} className="flex items-center gap-2 rounded-xl bg-emerald-400 px-5 py-3 text-[9px] font-black uppercase tracking-widest text-black disabled:opacity-50">
                  {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
                  {generating ? 'Collecting selected data…' : 'Generate preview'}
                </button>
              </div>
            </form>

            <aside className="space-y-3 p-5 sm:p-7">
              <div className="flex items-center justify-between">
                <h3 className="text-[10px] font-black uppercase tracking-widest text-white/65">Private report history</h3>
                <span className="text-[8px] text-white/30">Latest 20</span>
              </div>
              {historyLoading && <p className="text-xs text-white/35">Loading report history…</p>}
              {!historyLoading && history.length === 0 && <p className="rounded-xl border border-dashed border-white/10 p-4 text-xs text-white/40">No reports generated in this session.</p>}
              <div className="space-y-2">
                {history.map((item) => (
                  <article key={item.id} className="flex items-start gap-2 rounded-xl border border-white/10 bg-white/[0.025] p-3">
                    <button type="button" onClick={() => void openHistory(item)} className="min-w-0 flex-1 text-left">
                      <span className="block truncate text-xs font-bold">{item.title}</span>
                      <span className="mt-1 block truncate text-[9px] text-white/40">{item.area_summary}</span>
                      <span className="mt-1 block text-[8px] text-white/30">{formatReportDate(item.generated_at)}</span>
                    </button>
                    <button type="button" onClick={() => void remove(item)} aria-label={`Delete ${item.title}`} className="rounded-lg p-2 text-white/35 hover:bg-rose-400/10 hover:text-rose-300"><Trash2 className="h-4 w-4" /></button>
                  </article>
                ))}
              </div>
            </aside>
          </div>
        ) : report ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-5 custom-scrollbar sm:p-8">
            <div className="mx-auto max-w-4xl space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-emerald-400/20 bg-emerald-400/[0.04] p-5">
                <div>
                  <p className="text-[9px] font-black uppercase tracking-[0.3em] text-emerald-300">UrbanInsight analysis · not official government document</p>
                  <h3 className="mt-2 text-2xl font-black italic uppercase tracking-tight">{report.title}</h3>
                  {report.description && <p className="mt-2 max-w-2xl text-xs text-white/55">{report.description}</p>}
                  <p className="mt-2 text-[9px] text-white/35">Generated {formatReportDate(report.generated_at)} · {report.area_summary}</p>
                </div>
                <button type="button" onClick={() => void download(report)} disabled={downloading} className="flex items-center gap-2 rounded-xl bg-emerald-400 px-4 py-2.5 text-[9px] font-black uppercase tracking-widest text-black disabled:opacity-50">
                  {downloading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Download PDF
                </button>
              </div>

              <section>
                <h4 className="text-[10px] font-black uppercase tracking-widest text-white/70">Executive summary</h4>
                <p className="mt-2 text-xs leading-relaxed text-white/60">{report.summary}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {(Object.entries(report.data_quality) as Array<[ReportStatus, number]>).map(([status, count]) => (
                    <span key={status} className={cn('rounded-full border px-2.5 py-1 text-[8px] font-black uppercase tracking-widest', STATUS_TONE[status])}>{status} · {count}</span>
                  ))}
                </div>
              </section>

              <section>
                <h4 className="text-[10px] font-black uppercase tracking-widest text-white/70">Geographic overview</h4>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {report.areas.map((area) => (
                    <div key={area.id} className="rounded-xl border border-white/10 bg-white/[0.025] p-3">
                      <p className="text-xs font-bold">{area.name}</p>
                      <p className="mt-1 text-[9px] text-white/40">{area.selection_type === 'polygon' ? 'Polygon centroid sample (not area-wide)' : 'Selected map point'} · {area.latitude.toFixed(5)}, {area.longitude.toFixed(5)}</p>
                      <p className="mt-2 text-[8px] text-white/30">Map preview is not available in the PDF export; coordinates are included.</p>
                    </div>
                  ))}
                </div>
              </section>

              <section>
                <h4 className="text-[10px] font-black uppercase tracking-widest text-white/70">Metric analysis</h4>
                <div className="mt-2 space-y-3">
                  {report.areas.map((area) => (
                    <div key={area.id} className="overflow-hidden rounded-xl border border-white/10">
                      <div className="border-b border-white/10 bg-white/[0.03] px-3 py-2 text-xs font-bold">{area.name}</div>
                      {area.metrics.length === 0 && <p className="p-3 text-[10px] text-white/35">No metrics selected for this area.</p>}
                      {area.metrics.map((metric) => (
                        <div key={metric.metric_id} className="grid gap-2 border-b border-white/5 p-3 last:border-0 sm:grid-cols-[1.2fr_.8fr_auto]">
                          <div>
                            <p className="text-[10px] font-bold">{metric.metric_name}</p>
                            <p className="mt-1 text-[9px] text-white/40">{metric.geographic_scope}</p>
                          </div>
                          <div>
                            <p className="text-xs font-black">{metric.value === null ? 'Unavailable' : `${metric.value} ${metric.unit}`}</p>
                            <p className="mt-1 text-[8px] text-white/35">Observed {formatReportDate(metric.observed_at)} · fetched {formatReportDate(metric.fetched_at)}</p>
                          </div>
                          {metric.status !== 'DEMO' && (
                            <span className={cn('h-fit rounded-full border px-2 py-1 text-center text-[8px] font-black uppercase tracking-widest', STATUS_TONE[metric.status])}>{metric.status}</span>
                          )}
                          <div className="text-[9px] text-white/40 sm:col-span-3">Source: {metric.source}{metric.methodology ? ` · ${metric.methodology}` : ''}{metric.limitation ? ` · ${metric.limitation}` : ''}</div>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </section>

              {report.sections.map((section) => (
                <section key={section.module}>
                  <div className="flex items-center gap-2">
                    <BarChart3 className="h-4 w-4 text-emerald-300" />
                    <h4 className="text-[10px] font-black uppercase tracking-widest text-white/70">{section.title}</h4>
                    {section.status !== 'DEMO' && (
                      <span className={cn('rounded-full border px-2 py-0.5 text-[8px] font-black', STATUS_TONE[section.status])}>{section.status}</span>
                    )}
                  </div>
                  <p className="mt-2 text-[9px] text-white/40">Source: {section.source} · Scope: {section.geographic_scope} · Observed {formatReportDate(section.observed_at)}</p>
                  {section.summary && <p className="mt-2 text-xs text-white/60">{section.summary}</p>}
                  {section.module === 'reservoirs' && section.items.map((item, index) => (
                    <p key={`${item.name}-${index}`} className="mt-1 text-[10px] text-white/60">{item.name}: {item.value ?? 'Unavailable'} {item.unit} · {item.status}</p>
                  ))}
                  {section.module === 'urbanpulse' && section.items.map((item, index) => (
                    <div key={`${item.title}-${index}`} className="mt-2 rounded-xl border border-white/10 p-3">
                      <p className="text-[10px] font-bold">{item.title}</p>
                      <p className="mt-1 text-[9px] text-white/45">{item.category} · {item.status} · {item.location_name || `${item.latitude}, ${item.longitude}`}</p>
                      <p className="mt-1 text-[8px] text-white/35">Submitted {formatReportDate(String(item.created_at))} · {item.support_count} supports · community-submitted, not official verification</p>
                    </div>
                  ))}
                  <p className="mt-2 text-[9px] text-amber-200/70">{section.limitation}</p>
                </section>
              ))}

              <section className="rounded-xl border border-white/10 p-4">
                <h4 className="text-[10px] font-black uppercase tracking-widest text-white/70">Data sources & limitations</h4>
                <p className="mt-2 text-[10px] leading-relaxed text-white/50">{report.summary}</p>
                <div className="mt-3 space-y-1">
                  {REPORT_MODULES.filter((module) => report.modules.includes(module.id)).map((module) => (
                    <p key={module.id} className="text-[9px] text-white/45">{module.label}: {module.detail}</p>
                  ))}
                </div>
              </section>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}

