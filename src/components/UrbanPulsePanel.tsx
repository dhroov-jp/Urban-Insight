import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  AlertTriangle,
  Bus,
  Camera,
  Car,
  Check,
  ChevronDown,
  CircleHelp,
  Clock3,
  Construction,
  Droplet,
  HardHat,
  ImagePlus,
  Lightbulb,
  Loader2,
  MapPin,
  MapPinned,
  Maximize2,
  Navigation,
  Search,
  ShieldAlert,
  ThumbsUp,
  ThumbsDown,
  Waves,
  X,
  Trash2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { geocodeLocation, type GeocodingResult } from '../lib/geocoding';
import {
  fetchUrbanPulse,
  fetchUrbanPulseReport,
  fetchUrbanPulseStatusHistory,
  formatUrbanPulseDate,
  PULSE_CATEGORIES,
  resolveUrbanPulsePhotoUrl,
  submitUrbanPulseReport,
  supportUrbanPulseReport,
  urbanPulseFeedState,
  validateUrbanPulsePhoto,
  voteUrbanPulseReport,
  type PulseCategory,
  type PulseSort,
  type PulseStatus,
  type UrbanPulseDraft,
  type UrbanPulseReport,
  type UrbanPulseStatusEvent,
} from '../lib/urbanPulseApi';
import { cn } from '../lib/utils';

const categoryIcons: Record<string, LucideIcon> = {
  construction: Construction,
  road: MapPinned,
  traffic: Car,
  water: Droplet,
  flood: Waves,
  waste: Trash2,
  lighting: Lightbulb,
  obstruction: HardHat,
  safety: ShieldAlert,
  transit: Bus,
  other: CircleHelp,
};

const statusLabels: Record<PulseStatus, string> = {
  SUBMITTED: 'Submitted',
  UNDER_REVIEW: 'Under Review',
  ACKNOWLEDGED: 'Acknowledged',
  IN_PROGRESS: 'In Progress',
  RESOLVED: 'Resolved',
  REJECTED: 'Rejected',
};

const statusTone: Record<PulseStatus, string> = {
  SUBMITTED: 'text-sky-300 border-sky-400/20 bg-sky-400/10',
  UNDER_REVIEW: 'text-amber-300 border-amber-400/20 bg-amber-400/10',
  ACKNOWLEDGED: 'text-indigo-300 border-indigo-400/20 bg-indigo-400/10',
  IN_PROGRESS: 'text-orange-300 border-orange-400/20 bg-orange-400/10',
  RESOLVED: 'text-emerald-300 border-emerald-400/20 bg-emerald-400/10',
  REJECTED: 'text-rose-300 border-rose-400/20 bg-rose-400/10',
};

export interface UrbanPulseLocation {
  latitude: number;
  longitude: number;
  location_name?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  initialLocation?: UrbanPulseLocation | null;
  onLocationChange: (location: UrbanPulseLocation | null) => void;
  onRequestMapPick: () => void;
  onFocusReport: (report: UrbanPulseReport) => void;
  onReportsChange: (reports: UrbanPulseReport[]) => void;
  sessionDisplayId?: string | null;
  sessionLoading?: boolean;
  sessionError?: string | null;
  onRetrySession?: () => void;
}

function toLocalDateTimeInputValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const defaultDraft = (): UrbanPulseDraft => ({
  title: '',
  category: '',
  description: '',
  latitude: null,
  longitude: null,
  location_name: '',
  incident_at: toLocalDateTimeInputValue(new Date()),
  photo: null,
});

function categoryName(category: PulseCategory): string {
  return PULSE_CATEGORIES.find((item) => item.id === category)?.label ?? 'Other Civic Issue';
}

function shortDescription(description: string): string {
  return description.length > 150 ? `${description.slice(0, 147).trimEnd()}…` : description;
}

export default function UrbanPulsePanel({
  open,
  onClose,
  initialLocation,
  onLocationChange,
  onRequestMapPick,
  onFocusReport,
  onReportsChange,
  sessionDisplayId = null,
  sessionLoading = false,
  sessionError = null,
  onRetrySession,
}: Props) {
  const [reports, setReports] = useState<UrbanPulseReport[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<PulseCategory | ''>('');
  const [statusFilter, setStatusFilter] = useState<PulseStatus | 'OPEN' | ''>('');
  const [sort, setSort] = useState<PulseSort>('latest');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [nearby, setNearby] = useState<{ latitude: number; longitude: number } | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState<UrbanPulseDraft>(defaultDraft);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [lightboxPhoto, setLightboxPhoto] = useState<{ url: string; title: string } | null>(null);
  const [locationSearch, setLocationSearch] = useState('');
  const [locationResults, setLocationResults] = useState<GeocodingResult[]>([]);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);
  const [selectedReport, setSelectedReport] = useState<UrbanPulseReport | null>(null);
  const [statusHistory, setStatusHistory] = useState<UrbanPulseStatusEvent[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [supportingIds, setSupportingIds] = useState<Set<string>>(new Set());
  const [votedIds, setVotedIds] = useState<Set<string>>(new Set());
  const [supportError, setSupportError] = useState<string | null>(null);
  const requestControllerRef = useRef<AbortController | null>(null);
  const locationControllerRef = useRef<AbortController | null>(null);
  const detailControllerRef = useRef<AbortController | null>(null);
  const supportPendingRef = useRef<Set<string>>(new Set());
  const reportsRef = useRef<UrbanPulseReport[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    reportsRef.current = reports;
  }, [reports]);

  useEffect(() => {
    if (!draft.photo) {
      setPhotoPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(draft.photo);
    setPhotoPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [draft.photo]);

  useEffect(() => {
    if (!lightboxPhoto) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLightboxPhoto(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxPhoto]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!initialLocation) return;
    setDraft((current) => ({
      ...current,
      latitude: initialLocation.latitude,
      longitude: initialLocation.longitude,
      location_name: initialLocation.location_name ?? '',
    }));
  }, [initialLocation]);

  const load = useCallback(async (offset = 0, append = false) => {
    requestControllerRef.current?.abort();
    const controller = new AbortController();
    requestControllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const page = await fetchUrbanPulse({
        category: categoryFilter,
        status: statusFilter,
        sort,
        search: debouncedSearch,
        limit: 20,
        offset,
        ...(nearby ? { latitude: nearby.latitude, longitude: nearby.longitude, radius_km: 10 } : {}),
      }, controller.signal);
      if (controller.signal.aborted) return;
      const nextReports = append ? [...reportsRef.current, ...page.reports] : page.reports;
      setReports(nextReports);
      reportsRef.current = nextReports;
      setTotal(page.total);
      setNextOffset(page.next_offset);
      onReportsChange(nextReports);
    } catch (requestError) {
      if (controller.signal.aborted || (requestError instanceof Error && requestError.name === 'AbortError')) return;
      setError(requestError instanceof Error ? requestError.message : 'Community feed is unavailable.');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [categoryFilter, debouncedSearch, nearby, onReportsChange, sort, statusFilter]);

  useEffect(() => {
    if (!open || selectedReport) return;
    void load();
    return () => requestControllerRef.current?.abort();
  }, [load, open, selectedReport]);

  useEffect(() => {
    if (!open || !locationSearch.trim()) {
      setLocationResults([]);
      return;
    }
    locationControllerRef.current?.abort();
    const controller = new AbortController();
    locationControllerRef.current = controller;
    const timer = window.setTimeout(async () => {
      try {
        const results = await geocodeLocation(locationSearch, controller.signal, 4);
        if (!controller.signal.aborted) {
          setLocationResults(results.filter((item) =>
            Number.isFinite(item.latitude) && Number.isFinite(item.longitude)
            && item.latitude >= -90 && item.latitude <= 90
            && item.longitude >= -180 && item.longitude <= 180));
        }
      } catch (searchError) {
        if (!controller.signal.aborted) {
          setLocationError(searchError instanceof Error ? searchError.message : 'Location search failed.');
        }
      }
    }, 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [locationSearch, open]);

  useEffect(() => () => {
    requestControllerRef.current?.abort();
    locationControllerRef.current?.abort();
    detailControllerRef.current?.abort();
  }, []);

  const setDraftLocation = (location: UrbanPulseLocation) => {
    setDraft((current) => ({
      ...current,
      latitude: location.latitude,
      longitude: location.longitude,
      location_name: location.location_name ?? '',
    }));
    setLocationSearch('');
    setLocationResults([]);
    setLocationError(null);
    onLocationChange(location);
  };

  const clearSelectedPhoto = () => {
    setDraft((current) => ({ ...current, photo: null }));
    setPhotoError(null);
    setUploadProgress(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (cameraInputRef.current) cameraInputRef.current.value = '';
  };

  const handlePhotoSelect = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = '';
    if (!file) return;
    const validationError = validateUrbanPulsePhoto(file);
    if (validationError) {
      setPhotoError(validationError);
      return;
    }
    setPhotoError(null);
    setDraft((current) => ({ ...current, photo: file }));
  };

  const useCurrentLocation = () => {
    if (!navigator.geolocation) {
      setLocationError('Location access is not available in this browser.');
      return;
    }
    setLocating(true);
    setLocationError(null);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setDraftLocation({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        });
        setLocating(false);
      },
      (geoError) => {
        setLocationError(geoError.code === geoError.PERMISSION_DENIED
          ? 'Location permission was denied. Choose a map point or search for a place.'
          : 'Unable to determine your current location.');
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    );
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError(null);
    setSuccess(null);
    setLocationError(null);
    setPhotoError(null);
    setSubmitting(true);
    setUploadProgress(draft.photo ? 0 : null);
    try {
      const created = await submitUrbanPulseReport(
        draft,
        undefined,
        draft.photo ? (percent) => setUploadProgress(percent) : undefined,
      );
      const nextReports = [created, ...reportsRef.current.filter((report) => report.id !== created.id)];
      setReports(nextReports);
      reportsRef.current = nextReports;
      setTotal((count) => count + 1);
      onReportsChange(nextReports);
      setDraft(defaultDraft());
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (cameraInputRef.current) cameraInputRef.current.value = '';
      onLocationChange(null);
      setComposerOpen(false);
      setSuccess(`Report submitted (ID: ${created.id.slice(0, 8)}…) and is now visible in the feed.`);
      setCategoryFilter('');
      setStatusFilter('');
      setSort('latest');
      setNearby(null);
      setSearch('');
      setDebouncedSearch('');
    } catch (submitError) {
      const message = submitError instanceof Error ? submitError.message : 'Unable to submit report.';
      if (draft.photo && /photo|image|jpeg|png|webp|8 mb/i.test(message)) {
        setPhotoError(message);
      } else {
        setError(message);
      }
    } finally {
      setSubmitting(false);
      setUploadProgress(null);
    }
  };

  const openDetails = async (report: UrbanPulseReport) => {
    detailControllerRef.current?.abort();
    const controller = new AbortController();
    detailControllerRef.current = controller;
    setSelectedReport(report);
    setDetailLoading(true);
    setDetailError(null);
    setSupportError(null);
    onFocusReport(report);
    try {
      const [fullReport, history] = await Promise.all([
        fetchUrbanPulseReport(report.id, controller.signal),
        fetchUrbanPulseStatusHistory(report.id, controller.signal),
      ]);
      setSelectedReport(fullReport);
      setStatusHistory(history);
    } catch (detailErr) {
      if (!controller.signal.aborted) {
        setDetailError(detailErr instanceof Error ? detailErr.message : 'Unable to load report details.');
      }
    } finally {
      if (!controller.signal.aborted) setDetailLoading(false);
    }
  };

  const supportReport = async (report: UrbanPulseReport) => {
    if (supportPendingRef.current.has(report.id) || supportingIds.has(report.id)) return;
    supportPendingRef.current.add(report.id);
    setSupportError(null);
    try {
      const result = await supportUrbanPulseReport(report.id);
      setSupportingIds((current) => new Set(current).add(report.id));
      const updated = reportsRef.current.map((item) => item.id === report.id
        ? { ...item, support_count: result.support_count }
        : item);
      setReports(updated);
      reportsRef.current = updated;
      onReportsChange(updated);
      setSelectedReport((current) => current?.id === report.id
        ? { ...current, support_count: result.support_count }
        : current);
    } catch (voteError) {
      setSupportError(voteError instanceof Error ? voteError.message : 'Unable to support this report.');
    } finally {
      supportPendingRef.current.delete(report.id);
    }
  };

  const voteOnReport = async (report: UrbanPulseReport, vote: 'confirm' | 'disagree') => {
    if (votedIds.has(report.id) || supportPendingRef.current.has(`vote:${report.id}`)) return;
    const requestKey = `vote:${report.id}`;
    supportPendingRef.current.add(requestKey);
    setSupportError(null);
    try {
      const result = await voteUrbanPulseReport(report.id, vote);
      setVotedIds((current) => new Set(current).add(report.id));
      const updated = reportsRef.current.map((item) => item.id === report.id
        ? { ...item, confirmations: result.confirmations, disagreements: result.disagreements }
        : item);
      setReports(updated);
      reportsRef.current = updated;
      onReportsChange(updated);
      setSelectedReport((current) => current?.id === report.id
        ? { ...current, confirmations: result.confirmations, disagreements: result.disagreements }
        : current);
    } catch (voteError) {
      setSupportError(voteError instanceof Error ? voteError.message : 'Unable to record community feedback.');
    } finally {
      supportPendingRef.current.delete(requestKey);
    }
  };

  const activateNearby = () => {
    if (!navigator.geolocation) {
      setError('Location access is not available in this browser.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => setNearby({ latitude: coords.latitude, longitude: coords.longitude }),
      () => setError('Location permission was not granted; nearby reports are unavailable.'),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 },
    );
  };

  const categoryFilterOptions = useMemo(() => PULSE_CATEGORIES, []);
  const feedState = urbanPulseFeedState(loading, reports.length, Boolean(error));

  if (!open) return null;

  const reportCards = (
    <>
      {feedState === 'loading' && (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-white/45">
          <Loader2 className="h-4 w-4 animate-spin text-emerald-400" /> Loading reports…
        </div>
      )}
      {feedState === 'empty' && (
        <div className="py-12 text-center text-white/45">
          <MapPinned className="mx-auto mb-3 h-8 w-8 text-emerald-400/60" />
          <p className="text-xs font-black uppercase tracking-widest">No reports match these filters</p>
          <p className="mt-2 text-[10px]">Adjust the filters or submit a civic report.</p>
        </div>
      )}
      {reports.map((report) => {
        const category = PULSE_CATEGORIES.find((item) => item.id === report.category) ?? PULSE_CATEGORIES[9];
        const Icon = categoryIcons[category.icon];
        const photoUrl = resolveUrbanPulsePhotoUrl(report.photo_url);
        return (
          <article key={report.id} className="rounded-2xl border border-white/10 bg-white/[0.035] p-4">
            <div className="flex items-start gap-3">
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => void openDetails(report)}>
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border" style={{ color: category.color, borderColor: `${category.color}55`, backgroundColor: `${category.color}12` }}>
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-bold text-white">{report.title}</span>
                    <span className="mt-1 block text-[9px] font-black uppercase tracking-wider" style={{ color: category.color }}>{category.label}</span>
                  </span>
                  <span className={cn('shrink-0 rounded-full border px-2 py-1 text-[8px] font-bold uppercase', statusTone[report.status])}>{statusLabels[report.status]}</span>
                </div>
                <span className="mt-3 block text-[11px] leading-relaxed text-white/65">{shortDescription(report.description)}</span>
              </button>
            </div>
            {photoUrl && (
              <button
                type="button"
                onClick={() => setLightboxPhoto({ url: photoUrl, title: report.title })}
                className="group relative mt-3 block w-full overflow-hidden rounded-xl border border-white/10 bg-black/30"
                aria-label={`Open larger preview of photo for ${report.title}`}
              >
                <img
                  src={photoUrl}
                  alt={`Incident photo for ${report.title}`}
                  loading="lazy"
                  className="max-h-52 w-full object-contain transition-transform duration-200 group-hover:scale-[1.01]"
                />
                <span className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-lg border border-white/15 bg-black/70 px-2 py-1 text-[8px] font-bold uppercase tracking-wider text-white/85">
                  <Maximize2 className="h-2.5 w-2.5" /> Preview
                </span>
              </button>
            )}
            <button type="button" className="mt-3 block w-full text-left" onClick={() => void openDetails(report)}>
              <span className="flex items-center gap-1 text-[9px] text-white/40">
                <MapPin className="h-3 w-3 shrink-0" />
                <span className="truncate">{report.location_name || `${report.latitude.toFixed(5)}, ${report.longitude.toFixed(5)}`}</span>
              </span>
              <span className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[9px] text-white/35">
                <span className="flex items-center gap-1"><Clock3 className="h-3 w-3" />{formatUrbanPulseDate(report.created_at)} IST</span>
                <span className="flex items-center gap-2">
                  {report.session_display_id && (
                    <span className="rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[8px] text-emerald-300/85">
                      {report.session_display_id}
                    </span>
                  )}
                  <span>{report.support_count} support{report.support_count === 1 ? '' : 's'}</span>
                </span>
              </span>
            </button>
            <div className="mt-3 flex items-center justify-between border-t border-white/5 pt-3">
              <button type="button" onClick={() => onFocusReport(report)} className="flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-emerald-300 hover:text-emerald-200">
                <MapPin className="h-3 w-3" /> View on map
              </button>
              <span className="flex items-center gap-2 text-[8px] text-white/35">
                <button type="button" disabled={votedIds.has(report.id)} onClick={() => void voteOnReport(report, 'confirm')} aria-label={`Confirm ${report.title}`} className="flex items-center gap-1 hover:text-emerald-300 disabled:opacity-40"><ThumbsUp className="h-3 w-3" />{report.confirmations}</button>
                <button type="button" disabled={votedIds.has(report.id)} onClick={() => void voteOnReport(report, 'disagree')} aria-label={`Disagree with ${report.title}`} className="flex items-center gap-1 hover:text-rose-300 disabled:opacity-40"><ThumbsDown className="h-3 w-3" />{report.disagreements}</button>
              </span>
              <button
                type="button"
                disabled={supportingIds.has(report.id) || supportPendingRef.current.has(report.id)}
                onClick={() => void supportReport(report)}
                className="flex items-center gap-1 rounded-lg border border-emerald-400/20 px-2.5 py-1.5 text-[9px] font-black text-emerald-200 hover:bg-emerald-400/10 disabled:opacity-40"
              >
                {supportingIds.has(report.id) ? <Check className="h-3 w-3" /> : <ThumbsUp className="h-3 w-3" />}
                {supportingIds.has(report.id) ? 'Supported' : 'Support'} · {report.support_count}
              </button>
            </div>
          </article>
        );
      })}
      {nextOffset !== null && (
        <button type="button" disabled={loading} onClick={() => void load(nextOffset, true)} className="w-full rounded-xl border border-white/10 py-2.5 text-[10px] font-black uppercase tracking-widest text-white/60 hover:bg-white/5 disabled:opacity-40">
          {loading ? 'Loading…' : 'Load more reports'}
        </button>
      )}
    </>
  );

  const selectedPhotoUrl = selectedReport ? resolveUrbanPulsePhotoUrl(selectedReport.photo_url) : null;

  return (
    <div className="fixed inset-0 z-[100] pointer-events-none">
      <div aria-hidden="true" className="absolute inset-0 bg-black/35 pointer-events-none" />
      <aside className="urban-pulse-panel absolute right-3 top-3 bottom-3 flex w-[min(520px,calc(100%-1.5rem))] flex-col overflow-hidden rounded-[2rem] border border-white/10 glass shadow-2xl pointer-events-auto sm:right-5 sm:top-5 sm:bottom-5">
        <header className="flex items-start justify-between border-b border-white/10 p-5 sm:p-6">
          <div>
            <p className="text-[9px] font-black uppercase tracking-[0.3em] text-emerald-400">Community civic reports</p>
            <h2 className="mt-1 text-3xl font-black italic uppercase tracking-tighter">Urban<span className="text-emerald-400">Pulse</span></h2>
            <p className="mt-2 text-[10px] text-white/45">Resident-submitted reports · Not official verification</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {sessionDisplayId ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/25 bg-emerald-400/10 px-2.5 py-0.5 font-mono text-[9px] font-bold text-emerald-300">
                  Anonymous ID: {sessionDisplayId}
                </span>
              ) : sessionLoading ? (
                <span className="inline-flex items-center gap-1 text-[9px] text-white/45">
                  <Loader2 className="h-3 w-3 animate-spin" /> Assigning session ID…
                </span>
              ) : sessionError ? (
                <span className="inline-flex items-center gap-2 text-[9px] text-rose-300">
                  {sessionError}
                  {onRetrySession && (
                    <button type="button" onClick={onRetrySession} className="underline hover:text-rose-200">Retry</button>
                  )}
                </span>
              ) : null}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close UrbanPulse panel" className="rounded-xl p-2 text-white/60 hover:bg-white/10"><X className="h-4 w-4" /></button>
        </header>

        {selectedReport ? (
          <section className="flex-1 overflow-y-auto p-5 custom-scrollbar">
            <button type="button" onClick={() => { detailControllerRef.current?.abort(); setSelectedReport(null); setError(null); }} className="mb-5 text-[9px] font-black uppercase tracking-widest text-emerald-300 hover:text-emerald-200">← Back to report feed</button>
            {detailLoading ? <div className="py-10 text-center text-xs text-white/50"><Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin" />Loading report details…</div> : (
              <>
                {detailError && <p role="alert" className="mb-4 rounded-xl border border-rose-400/20 bg-rose-400/5 p-3 text-[10px] text-rose-200">{detailError}</p>}
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-[9px] font-black uppercase tracking-widest text-emerald-300">{categoryName(selectedReport.category)}</p>
                    <h3 className="mt-2 text-2xl font-black leading-tight text-white">{selectedReport.title}</h3>
                  </div>
                  <span className={cn('shrink-0 rounded-full border px-2.5 py-1.5 text-[9px] font-bold uppercase', statusTone[selectedReport.status])}>{statusLabels[selectedReport.status]}</span>
                </div>
                {selectedPhotoUrl && (
                  <button
                    type="button"
                    onClick={() => setLightboxPhoto({ url: selectedPhotoUrl, title: selectedReport.title })}
                    className="group relative mt-4 block w-full overflow-hidden rounded-2xl border border-white/10 bg-black/35"
                    aria-label={`Open larger preview of photo for ${selectedReport.title}`}
                  >
                    <img
                      src={selectedPhotoUrl}
                      alt={`Incident photo for ${selectedReport.title}`}
                      className="max-h-72 w-full object-contain"
                    />
                    <span className="absolute right-3 bottom-3 inline-flex items-center gap-1 rounded-lg border border-white/15 bg-black/70 px-2.5 py-1 text-[9px] font-bold uppercase tracking-wider text-white/90">
                      <Maximize2 className="h-3 w-3" /> Enlarge photo
                    </span>
                  </button>
                )}
                <p className="mt-4 whitespace-pre-wrap text-sm leading-relaxed text-white/75">{selectedReport.description}</p>
                <div className="mt-5 space-y-2 rounded-2xl border border-white/10 bg-white/[0.03] p-4 text-[10px] text-white/55">
                  <p className="flex items-center gap-2"><MapPin className="h-3.5 w-3.5 text-emerald-300" />{selectedReport.location_name || `${selectedReport.latitude.toFixed(6)}, ${selectedReport.longitude.toFixed(6)}`}</p>
                  {selectedReport.incident_at && (
                    <p>Incident time: {formatUrbanPulseDate(selectedReport.incident_at)} IST</p>
                  )}
                  <p>Submitted: {formatUrbanPulseDate(selectedReport.created_at)} IST</p>
                  <p>Last updated: {formatUrbanPulseDate(selectedReport.updated_at)} IST</p>
                  {selectedReport.session_display_id && (
                    <p>Anonymous ID: <span className="font-mono text-emerald-300">{selectedReport.session_display_id}</span></p>
                  )}
                  <button type="button" onClick={() => onFocusReport(selectedReport)} className="mt-1 flex items-center gap-2 font-black uppercase tracking-wider text-emerald-300">
                    <Navigation className="h-3.5 w-3.5" /> Focus map location
                  </button>
                </div>
                <div className="mt-5 rounded-2xl border border-white/10 p-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-[10px] font-black uppercase tracking-widest text-white/60">Official status history</h4>
                    <span className="text-[9px] text-white/35">{selectedReport.support_count} support{selectedReport.support_count === 1 ? '' : 's'}</span>
                  </div>
                  {statusHistory.length ? (
                    <ol className="mt-4 space-y-4">
                      {statusHistory.map((event) => (
                        <li key={`${event.status}-${event.changed_at}`} className="flex gap-3">
                          <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                          <div>
                            <p className="text-[10px] font-bold text-white/80">{statusLabels[event.status]}</p>
                            {event.previous_status && (
                              <p className="mt-1 text-[9px] text-white/45">
                                Changed from {statusLabels[event.previous_status]}
                              </p>
                            )}
                            <p className="mt-1 text-[9px] text-white/40">{formatUrbanPulseDate(event.changed_at)} IST</p>
                            {event.note && <p className="mt-1 text-[9px] text-white/45">{event.note}</p>}
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : <p className="mt-3 text-[10px] text-white/45">No status updates are available.</p>}
                  <p className="mt-4 border-t border-white/5 pt-3 text-[9px] leading-relaxed text-amber-200/60">Community support does not mean that an authority has verified or acknowledged this report.</p>
                </div>
                {supportError && <p role="alert" className="mt-4 text-[10px] text-rose-300">{supportError}</p>}
                <div className="mt-4 flex items-center justify-center gap-4 text-[9px] text-white/45">
                  <button type="button" disabled={votedIds.has(selectedReport.id)} onClick={() => void voteOnReport(selectedReport, 'confirm')} className="flex items-center gap-1 hover:text-emerald-300 disabled:opacity-40"><ThumbsUp className="h-3 w-3" />Community confirm · {selectedReport.confirmations}</button>
                  <button type="button" disabled={votedIds.has(selectedReport.id)} onClick={() => void voteOnReport(selectedReport, 'disagree')} className="flex items-center gap-1 hover:text-rose-300 disabled:opacity-40"><ThumbsDown className="h-3 w-3" />Disagree · {selectedReport.disagreements}</button>
                </div>
                <p className="mt-2 text-center text-[8px] text-white/30">Community feedback is not official verification.</p>
                <button type="button" disabled={supportingIds.has(selectedReport.id) || supportPendingRef.current.has(selectedReport.id)} onClick={() => void supportReport(selectedReport)} className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 py-3 text-[10px] font-black uppercase tracking-widest text-black disabled:opacity-40">
                  {supportingIds.has(selectedReport.id) ? <Check className="h-4 w-4" /> : <ThumbsUp className="h-4 w-4" />}
                  {supportingIds.has(selectedReport.id) ? 'You supported this report' : `Support this report · ${selectedReport.support_count}`}
                </button>
              </>
            )}
          </section>
        ) : composerOpen ? (
          <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center justify-between border-b border-white/10 px-5 py-3">
              <button
                type="button"
                onClick={() => { setComposerOpen(false); setError(null); setSuccess(null); }}
                className="text-[9px] font-black uppercase tracking-widest text-emerald-300 hover:text-emerald-200"
              >
                ← Back to report feed
              </button>
              <span className="text-[9px] font-black uppercase tracking-widest text-white/45">New Civic Report</span>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5 custom-scrollbar">
              {error && (
                <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-400/20 bg-rose-400/5 p-3 text-[10px] text-rose-200">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <input aria-label="Issue title" required minLength={3} maxLength={120} value={draft.title} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} placeholder="Issue title (3–120 characters)" className="w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-[10px] text-white outline-none focus:border-emerald-400/40" />
              <select aria-label="Issue category" required value={draft.category} onChange={(event) => setDraft((current) => ({ ...current, category: event.target.value as PulseCategory }))} className="w-full rounded-xl border border-white/10 bg-[#101414] px-3 py-2.5 text-[10px] text-white/75">
                <option value="">Select category</option>
                {PULSE_CATEGORIES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
              <textarea aria-label="Issue description" required minLength={10} maxLength={1000} value={draft.description} onChange={(event) => setDraft((current) => ({ ...current, description: event.target.value }))} placeholder="Describe the issue (10–1000 characters)" className="h-24 w-full resize-y rounded-xl border border-white/10 bg-black/30 p-3 text-[10px] text-white outline-none focus:border-emerald-400/40" />
              <label className="block space-y-1">
                <span className="text-[9px] font-bold uppercase tracking-wider text-white/45">Incident date &amp; time</span>
                <input
                  type="datetime-local"
                  aria-label="Incident date and time"
                  value={draft.incident_at ?? ''}
                  onChange={(event) => setDraft((current) => ({ ...current, incident_at: event.target.value }))}
                  className="w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-[10px] text-white outline-none focus:border-emerald-400/40"
                />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" disabled={locating} onClick={useCurrentLocation} className="flex items-center justify-center gap-1 rounded-xl border border-white/10 px-2 py-2 text-[9px] text-white/65 disabled:opacity-40">
                  {locating ? <Loader2 className="h-3 w-3 animate-spin" /> : <Navigation className="h-3 w-3" />}Use current location
                </button>
                <button type="button" onClick={onRequestMapPick} className="flex items-center justify-center gap-1 rounded-xl border border-white/10 px-2 py-2 text-[9px] text-white/65"><MapPin className="h-3 w-3" />Pick on map</button>
              </div>
              <div className="relative">
                <input value={locationSearch} onChange={(event) => { setLocationSearch(event.target.value); setLocationError(null); }} maxLength={120} placeholder="Search for a place" className="w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-[10px] text-white outline-none focus:border-emerald-400/40" />
                {locationResults.length > 0 && (
                  <div className="absolute bottom-full z-10 mb-1 max-h-36 w-full overflow-y-auto rounded-xl border border-white/10 bg-[#101414] shadow-xl">
                    {locationResults.map((item) => <button key={item.placeId} type="button" onClick={() => setDraftLocation({ latitude: item.latitude, longitude: item.longitude, location_name: item.displayName })} className="block w-full border-b border-white/5 px-3 py-2 text-left text-[9px] text-white/70 hover:bg-white/5">{item.displayName}</button>)}
                  </div>
                )}
              </div>
              {draft.latitude !== null && draft.longitude !== null ? (
                <p className="flex items-center gap-1 text-[9px] text-emerald-200/75"><MapPin className="h-3 w-3 shrink-0" /><span>{draft.location_name || `${draft.latitude.toFixed(6)}, ${draft.longitude.toFixed(6)}`}</span></p>
              ) : <p className="text-[9px] text-amber-200/75">Select the exact issue location before submitting.</p>}

              <div className="rounded-xl border border-white/10 bg-white/[0.025] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[9px] font-bold uppercase tracking-wider text-white/55">Incident photo (optional)</span>
                  <span className="text-[8px] text-white/35">JPEG, PNG, WebP · max 8 MB</span>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={handlePhotoSelect}
                  className="sr-only"
                  aria-label="Upload incident photo"
                />
                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  capture="environment"
                  onChange={handlePhotoSelect}
                  className="sr-only"
                  aria-label="Take incident photo with camera"
                />
                {draft.photo && photoPreviewUrl ? (
                  <div className="mt-2 space-y-2">
                    <img
                      src={photoPreviewUrl}
                      alt="Selected incident photo preview"
                      className="max-h-40 w-full rounded-xl border border-white/10 bg-black/35 object-contain"
                    />
                    <div className="flex items-center justify-between gap-2 text-[9px] text-white/60">
                      <span className="truncate">{draft.photo.name} ({formatFileSize(draft.photo.size)})</span>
                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => fileInputRef.current?.click()}
                          className="rounded-lg border border-white/10 px-2 py-1 text-[8px] font-bold uppercase tracking-wider text-white/75 hover:bg-white/10 disabled:opacity-40"
                        >
                          Replace
                        </button>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={clearSelectedPhoto}
                          className="rounded-lg border border-rose-400/25 px-2 py-1 text-[8px] font-bold uppercase tracking-wider text-rose-300 hover:bg-rose-400/10 disabled:opacity-40"
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => fileInputRef.current?.click()}
                      className="flex items-center justify-center gap-1.5 rounded-xl border border-white/10 px-2 py-2 text-[9px] text-white/70 hover:bg-white/5 disabled:opacity-40"
                    >
                      <ImagePlus className="h-3.5 w-3.5 text-emerald-300" /> Choose photo
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => cameraInputRef.current?.click()}
                      className="flex items-center justify-center gap-1.5 rounded-xl border border-white/10 px-2 py-2 text-[9px] text-white/70 hover:bg-white/5 disabled:opacity-40"
                    >
                      <Camera className="h-3.5 w-3.5 text-emerald-300" /> Take photo
                    </button>
                  </div>
                )}
                {photoError && <p role="alert" className="mt-2 text-[9px] text-rose-300">{photoError}</p>}
                {submitting && draft.photo && uploadProgress !== null && (
                  <div className="mt-2 space-y-1">
                    <div className="flex items-center justify-between text-[8px] text-emerald-200/80">
                      <span>Uploading photo…</span>
                      <span>{uploadProgress}%</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                      <div className="h-full rounded-full bg-emerald-400 transition-all duration-150" style={{ width: `${uploadProgress}%` }} />
                    </div>
                  </div>
                )}
              </div>

              {locationError && <p role="alert" className="text-[9px] text-rose-300">{locationError}</p>}
            </div>

            <div className="shrink-0 border-t border-white/10 p-4 space-y-2">
              <button type="submit" disabled={submitting} className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 py-3 text-[10px] font-black uppercase tracking-widest text-black hover:bg-emerald-400 disabled:opacity-40">
                {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                {submitting ? 'Submitting…' : 'Submit civic report'}
              </button>
              <p className="text-center text-[9px] text-white/30">Reports are community-submitted with your anonymous session ID. Official status changes require an authorized moderator.</p>
            </div>
          </form>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 border-b border-white/10 p-4">
              <label className="relative col-span-2">
                <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-white/35" />
                <input value={search} onChange={(event) => setSearch(event.target.value)} maxLength={100} placeholder="Search title or description" className="w-full rounded-xl border border-white/10 bg-black/30 py-2.5 pl-9 pr-3 text-[10px] text-white outline-none focus:border-emerald-400/40" />
              </label>
              <select aria-label="Filter by category" value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value as PulseCategory | '')} className="rounded-xl border border-white/10 bg-[#101414] px-3 py-2 text-[10px] text-white/75">
                <option value="">All categories</option>
                {categoryFilterOptions.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
              <select aria-label="Filter by status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as PulseStatus | 'OPEN' | '')} className="rounded-xl border border-white/10 bg-[#101414] px-3 py-2 text-[10px] text-white/75">
                <option value="">All statuses</option>
                <option value="OPEN">Open reports</option>
                {Object.entries(statusLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
              <select aria-label="Sort reports" value={sort} onChange={(event) => {
                const nextSort = event.target.value as PulseSort;
                setSort(nextSort);
                if (nextSort === 'recently_resolved') setStatusFilter('RESOLVED');
              }} className="rounded-xl border border-white/10 bg-[#101414] px-3 py-2 text-[10px] text-white/75">
                <option value="latest">Latest reports</option>
                <option value="most_supported">Most supported</option>
                <option value="recently_resolved">Recently resolved</option>
              </select>
              <button type="button" onClick={nearby ? () => setNearby(null) : activateNearby} className={cn('flex items-center justify-center gap-1 rounded-xl border px-3 py-2 text-[9px] font-black uppercase tracking-wider', nearby ? 'border-emerald-400/30 text-emerald-300' : 'border-white/10 text-white/55')}>
                <Navigation className="h-3 w-3" />{nearby ? 'Nearby · 10 km' : 'Nearby'}
              </button>
              <p className="col-span-2 text-[9px] text-white/35">{total} report{total === 1 ? '' : 's'} · {nearby ? 'within 10 km' : 'all areas'}</p>
            </div>

            {error && (
              <div role="alert" className="mx-4 mt-3 flex items-start gap-2 rounded-xl border border-rose-400/20 bg-rose-400/5 p-3 text-[10px] text-rose-200">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{error}</span>
                {feedState === 'error' && <button type="button" onClick={() => void load()} className="ml-auto underline">Retry</button>}
              </div>
            )}
            {success && <p role="status" className="mx-4 mt-3 rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-3 text-[10px] text-emerald-200">{success}</p>}
            {supportError && <p role="alert" className="mx-4 mt-3 rounded-xl border border-rose-400/20 bg-rose-400/5 p-3 text-[10px] text-rose-200">{supportError}</p>}

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 custom-scrollbar">{reportCards}</div>

            <div className="shrink-0 border-t border-white/10 p-4">
              <button type="button" onClick={() => {
                setComposerOpen(true);
                setDraft((current) => ({
                  ...current,
                  incident_at: current.incident_at || toLocalDateTimeInputValue(new Date()),
                }));
                setError(null);
                setSuccess(null);
              }} className="flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/30 py-3 text-[10px] font-black uppercase tracking-widest text-emerald-300 hover:bg-emerald-400/10">
                <MapPinned className="h-4 w-4" />
                Report a civic issue
              </button>
              <p className="mt-2 text-center text-[9px] text-white/30">Reports are community-submitted with your anonymous session ID. Official status changes require an authorized moderator.</p>
            </div>
          </>
        )}
      </aside>

      {lightboxPhoto && (
        <div
          className="fixed inset-0 z-[130] flex items-center justify-center bg-black/85 p-4 backdrop-blur-md pointer-events-auto"
          role="dialog"
          aria-modal="true"
          aria-label={`Photo preview for ${lightboxPhoto.title}`}
          onClick={() => setLightboxPhoto(null)}
        >
          <div
            className="relative flex max-h-[90vh] max-w-4xl flex-col items-center gap-3 rounded-2xl border border-white/15 bg-[#090d0b]/95 p-4 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex w-full items-center justify-between gap-4">
              <p className="truncate text-xs font-bold text-white">{lightboxPhoto.title}</p>
              <button
                type="button"
                onClick={() => setLightboxPhoto(null)}
                aria-label="Close photo preview"
                className="rounded-lg border border-white/10 p-1.5 text-white/70 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <img
              src={lightboxPhoto.url}
              alt={`Enlarged incident photo for ${lightboxPhoto.title}`}
              className="max-h-[76vh] w-auto max-w-full rounded-xl object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
}
