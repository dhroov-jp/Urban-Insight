import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Bell,
  Check,
  ChevronDown,
  ChevronUp,
  LocateFixed,
  MapPin,
  MapPinned,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '../lib/utils';
import {
  createSavedLocation,
  deleteSavedLocation,
  evaluateSavedLocationAlerts,
  fetchPersonalAlerts,
  fetchSavedLocations,
  formatSavedLocationDate,
  markAllPersonalAlertsRead,
  markPersonalAlertRead,
  removePersonalAlert,
  renameSavedLocation,
  saveLocationPreferences,
  type LocationAlertPreferencesDraft,
  type PersonalAlert,
  type SavedLocation,
} from '../lib/savedLocationsApi';

export interface SavedPoint {
  latitude: number;
  longitude: number;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onRequestMapPick: () => void;
  selectedPoint: SavedPoint | null;
  onSelectedPointConsumed: () => void;
  onUnreadCountChange: (count: number) => void;
  onFocusLocation: (point: SavedPoint) => void;
}

const defaultPreferences = (location: SavedLocation): LocationAlertPreferencesDraft => ({
  traffic_enabled: location.preferences?.traffic_enabled ?? true,
  traffic_threshold: location.preferences?.traffic_threshold ?? 70,
  air_quality_enabled: location.preferences?.air_quality_enabled ?? true,
  air_quality_threshold: location.preferences?.air_quality_threshold ?? 150,
  urbanpulse_enabled: location.preferences?.urbanpulse_enabled ?? true,
  urbanpulse_radius_km: location.preferences?.urbanpulse_radius_km ?? 5,
  paused: location.preferences?.paused ?? false,
});

function alertTypeLabel(type: PersonalAlert['alert_type']): string {
  if (type === 'air_quality') return 'Air quality';
  if (type === 'urbanpulse') return 'UrbanPulse report';
  return 'Traffic';
}

function dataStatusLabel(status: PersonalAlert['data_status']): string {
  return status === 'LIVE' ? 'LIVE' : status;
}

function LocationMetric({ label, metric }: {
  label: string;
  metric: SavedLocation['latest_metrics']['traffic'] | undefined;
}) {
  const isMissing = metric?.value === null || metric?.value === undefined;
  return (
    <div className="rounded-xl border border-white/5 bg-black/20 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[9px] font-black uppercase tracking-widest text-white/40">{label}</span>
        <span className={cn(
          'rounded-full border px-2 py-0.5 text-[8px] font-black uppercase tracking-widest',
          metric?.data_status === 'LIVE' ? 'border-emerald-400/20 bg-emerald-400/10 text-emerald-300'
            : metric?.data_status === 'ESTIMATED' ? 'border-amber-400/20 bg-amber-400/10 text-amber-300'
              : 'border-white/10 bg-white/5 text-white/45',
        )}>
          {metric?.data_status ?? 'UNAVAILABLE'}
        </span>
      </div>
      <p className="mt-2 text-sm font-bold">{isMissing ? 'Unavailable' : `${metric.value}${label === 'Traffic' ? '%' : ' AQI'}`}</p>
      <p className="mt-1 truncate text-[9px] text-white/35">{metric?.source ?? 'No provider observation yet'}</p>
      {metric?.observed_at && (
        <p className="mt-1 text-[9px] text-white/30">Observed {formatSavedLocationDate(metric.observed_at)} IST</p>
      )}
    </div>
  );
}

export default function SavedLocationsPanel({
  open,
  onClose,
  onRequestMapPick,
  selectedPoint,
  onSelectedPointConsumed,
  onUnreadCountChange,
  onFocusLocation,
}: Props) {
  const [locations, setLocations] = useState<SavedLocation[]>([]);
  const [alerts, setAlerts] = useState<PersonalAlert[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [tab, setTab] = useState<'locations' | 'alerts'>('locations');
  const [loading, setLoading] = useState(false);
  const [alertsLoading, setAlertsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [evaluating, setEvaluating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [expandedLocationId, setExpandedLocationId] = useState<string | null>(null);
  const [editingLocationId, setEditingLocationId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [preferences, setPreferences] = useState<Record<string, LocationAlertPreferencesDraft>>({});

  const refreshLocations = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const result = await fetchSavedLocations(signal);
      setLocations(result);
      setPreferences(Object.fromEntries(result.map((location) => [
        location.id,
        defaultPreferences(location),
      ])));
      const count = result.reduce((sum, location) => sum + location.unread_alert_count, 0);
      setUnreadCount(count);
      onUnreadCountChange(count);
      setError(null);
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
        setError(reason instanceof Error ? reason.message : 'Unable to load saved locations.');
      }
    } finally {
      setLoading(false);
    }
  }, [onUnreadCountChange]);

  const refreshAlerts = useCallback(async (offset = 0, append = false, signal?: AbortSignal) => {
    setAlertsLoading(true);
    try {
      const page = await fetchPersonalAlerts(offset, 20, signal);
      setAlerts((current) => append ? [...current, ...page.alerts] : page.alerts);
      setNextOffset(page.next_offset);
      setUnreadCount(page.unread_count);
      onUnreadCountChange(page.unread_count);
      setError(null);
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
        setError(reason instanceof Error ? reason.message : 'Unable to load alerts.');
      }
    } finally {
      setAlertsLoading(false);
    }
  }, [onUnreadCountChange]);

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    void refreshLocations(controller.signal);
    void refreshAlerts(0, false, controller.signal);
    return () => controller.abort();
  }, [open, refreshAlerts, refreshLocations]);

  useEffect(() => {
    if (!selectedPoint) return;
    setLatitude(selectedPoint.latitude.toFixed(6));
    setLongitude(selectedPoint.longitude.toFixed(6));
    setName((current) => current || `Saved location ${locations.length + 1}`);
    setDescription('');
    setTab('locations');
    setError(null);
    onSelectedPointConsumed();
  }, [locations.length, onSelectedPointConsumed, selectedPoint]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!latitude.trim() || !longitude.trim()) {
      setError('Choose a map point or provide both coordinates before saving.');
      return;
    }
    const parsedLatitude = Number(latitude);
    const parsedLongitude = Number(longitude);
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await createSavedLocation({
        name,
        latitude: parsedLatitude,
        longitude: parsedLongitude,
        description,
      });
      setName('');
      setDescription('');
      setLatitude('');
      setLongitude('');
      setNotice('Location saved. Alerts will be evaluated on the configured schedule.');
      await refreshLocations();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to save this location.');
    } finally {
      setSaving(false);
    }
  };

  const getCurrentLocation = () => {
    setError(null);
    if (!navigator.geolocation) {
      setError('This browser does not support location access.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLatitude(position.coords.latitude.toFixed(6));
        setLongitude(position.coords.longitude.toFixed(6));
        setName((current) => current || `Current location ${locations.length + 1}`);
      },
      (reason) => setError(reason.code === reason.PERMISSION_DENIED
        ? 'Location permission was denied. You can select a point on the map instead.'
        : 'Unable to read your current location.'),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    );
  };

  const savePreferences = async (location: SavedLocation) => {
    const current = preferences[location.id] ?? defaultPreferences(location);
    setSaving(true);
    setError(null);
    try {
      const updated = await saveLocationPreferences(location.id, current);
      setLocations((existing) => existing.map((entry) => entry.id === updated.id ? updated : entry));
      setPreferences((existing) => ({ ...existing, [location.id]: defaultPreferences(updated) }));
      setNotice(`Alert preferences saved for ${location.name}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to update alert preferences.');
    } finally {
      setSaving(false);
    }
  };

  const handleRename = async (location: SavedLocation) => {
    setSaving(true);
    setError(null);
    try {
      const updated = await renameSavedLocation(location.id, editingName);
      setLocations((existing) => existing.map((entry) => entry.id === updated.id ? updated : entry));
      setEditingLocationId(null);
      setNotice('Location name updated.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to rename this location.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (location: SavedLocation) => {
    if (!window.confirm(`Remove "${location.name}" and its alert history?`)) return;
    setError(null);
    try {
      await deleteSavedLocation(location.id);
      await refreshLocations();
      await refreshAlerts();
      setNotice('Saved location removed.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to remove this location.');
    }
  };

  const updatePreference = (locationId: string, patch: Partial<LocationAlertPreferencesDraft>) => {
    const location = locations.find((entry) => entry.id === locationId);
    const fallback = location ? defaultPreferences(location) : {
      traffic_enabled: true,
      traffic_threshold: 70,
      air_quality_enabled: true,
      air_quality_threshold: 150,
      urbanpulse_enabled: true,
      urbanpulse_radius_km: 5,
      paused: false,
    };
    setPreferences((current) => ({
      ...current,
      [locationId]: { ...(current[locationId] ?? fallback), ...patch },
    }));
  };

  const markRead = async (alert: PersonalAlert) => {
    if (alert.is_read) return;
    try {
      await markPersonalAlertRead(alert.id);
      setAlerts((current) => current.map((item) => item.id === alert.id ? { ...item, is_read: true } : item));
      await refreshAlerts();
      await refreshLocations();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to mark this alert as read.');
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await markAllPersonalAlertsRead();
      await refreshAlerts();
      await refreshLocations();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to mark alerts as read.');
    }
  };

  const handleRemoveAlert = async (alert: PersonalAlert) => {
    try {
      await removePersonalAlert(alert.id);
      setAlerts((current) => current.filter((item) => item.id !== alert.id));
      await refreshAlerts();
      await refreshLocations();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to remove this alert.');
    }
  };

  const handleEvaluate = async () => {
    setEvaluating(true);
    setError(null);
    setNotice(null);
    try {
      const result = await evaluateSavedLocationAlerts();
      setNotice(`Check complete: ${result.alerts_created} new alert${result.alerts_created === 1 ? '' : 's'} from ${result.locations_evaluated} saved locations.`);
      await refreshLocations();
      await refreshAlerts();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to check alerts right now.');
    } finally {
      setEvaluating(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[90] flex justify-end bg-black/70 p-0 backdrop-blur-sm sm:p-4" role="dialog" aria-modal="true" aria-label="Saved locations and alerts">
      <section className="glass flex h-full w-full max-w-2xl flex-col overflow-hidden border-white/10 bg-[#07100f]/95 shadow-2xl sm:rounded-[2rem]">
        <header className="flex items-start justify-between gap-4 border-b border-white/10 px-5 py-5 sm:px-7">
          <div>
            <p className="text-[9px] font-black uppercase tracking-[0.3em] text-emerald-300">Personal urban watchlist</p>
            <h2 className="mt-1 text-2xl font-black italic uppercase tracking-tight">Saved locations <span className="text-emerald-400">& alerts</span></h2>
            <p className="mt-2 max-w-lg text-xs leading-relaxed text-white/45">
              Alerts are evaluated periodically. Traffic values are estimates; provider observations must be fresh. This browser session is pseudonymous, not verified identity.
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close saved locations" className="rounded-xl border border-white/10 p-2 text-white/55 hover:bg-white/10 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </header>

        <div className="flex items-center justify-between gap-3 border-b border-white/10 px-5 py-3 sm:px-7">
          <div className="flex gap-2">
            <button type="button" onClick={() => setTab('locations')} className={cn('rounded-xl px-3 py-2 text-[9px] font-black uppercase tracking-widest', tab === 'locations' ? 'bg-emerald-400 text-black' : 'bg-white/5 text-white/50')}>
              <MapPin className="mr-1 inline h-3.5 w-3.5" /> Locations
            </button>
            <button type="button" onClick={() => { setTab('alerts'); void refreshAlerts(); }} className={cn('rounded-xl px-3 py-2 text-[9px] font-black uppercase tracking-widest', tab === 'alerts' ? 'bg-emerald-400 text-black' : 'bg-white/5 text-white/50')}>
              <Bell className="mr-1 inline h-3.5 w-3.5" /> Alerts{unreadCount > 0 ? ` (${unreadCount})` : ''}
            </button>
          </div>
          <button type="button" onClick={handleEvaluate} disabled={evaluating} className="flex items-center gap-2 rounded-xl border border-emerald-400/20 bg-emerald-400/10 px-3 py-2 text-[9px] font-black uppercase tracking-widest text-emerald-200 disabled:opacity-50">
            <RefreshCw className={cn('h-3.5 w-3.5', evaluating && 'animate-spin')} /> Check now
          </button>
        </div>

        {(error || notice) && (
          <div className={cn('mx-5 mt-4 rounded-xl border px-4 py-3 text-xs sm:mx-7', error ? 'border-rose-400/20 bg-rose-400/10 text-rose-200' : 'border-emerald-400/20 bg-emerald-400/10 text-emerald-200')}>
            {error ?? notice}
            {error && <button type="button" onClick={() => setError(null)} aria-label="Dismiss error" className="float-right"><X className="h-4 w-4" /></button>}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 custom-scrollbar sm:px-7">
          {tab === 'locations' ? (
            <div className="space-y-4">
              <form onSubmit={handleCreate} className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="text-[10px] font-black uppercase tracking-widest text-white/80"><Plus className="mr-1 inline h-4 w-4 text-emerald-400" /> Add a location</h3>
                  <div className="flex gap-2">
                    <button type="button" onClick={onRequestMapPick} className="flex items-center gap-1 rounded-lg border border-white/10 px-2 py-1.5 text-[8px] font-black uppercase tracking-widest text-white/60 hover:bg-white/10">
                      <MapPinned className="h-3.5 w-3.5" /> Pick map point
                    </button>
                    <button type="button" onClick={getCurrentLocation} className="flex items-center gap-1 rounded-lg border border-white/10 px-2 py-1.5 text-[8px] font-black uppercase tracking-widest text-white/60 hover:bg-white/10">
                      <LocateFixed className="h-3.5 w-3.5" /> Use my location
                    </button>
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <input required value={name} onChange={(event) => setName(event.target.value)} maxLength={60} placeholder="Location name" className="rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-xs outline-none focus:border-emerald-400/40" />
                  <input value={description} onChange={(event) => setDescription(event.target.value)} maxLength={160} placeholder="Optional note" className="rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-xs outline-none focus:border-emerald-400/40" />
                  <input required inputMode="decimal" value={latitude} onChange={(event) => setLatitude(event.target.value)} placeholder="Latitude" className="rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-xs outline-none focus:border-emerald-400/40" />
                  <input required inputMode="decimal" value={longitude} onChange={(event) => setLongitude(event.target.value)} placeholder="Longitude" className="rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-xs outline-none focus:border-emerald-400/40" />
                </div>
                <div className="mt-3 flex items-center justify-between gap-3">
                  <p className="text-[9px] text-white/30">{latitude && longitude ? `${latitude}, ${longitude}` : 'Coordinates are only set after your map selection or permission.'}</p>
                  <button type="submit" disabled={saving} className="rounded-xl bg-emerald-400 px-4 py-2 text-[9px] font-black uppercase tracking-widest text-black disabled:opacity-50">
                    {saving ? 'Saving…' : 'Save location'}
                  </button>
                </div>
              </form>

              {loading && locations.length === 0 && <p className="py-8 text-center text-xs text-white/40">Loading saved locations…</p>}
              {!loading && locations.length === 0 && (
                <div className="rounded-2xl border border-dashed border-white/10 py-8 text-center">
                  <MapPin className="mx-auto h-6 w-6 text-white/30" />
                  <p className="mt-3 text-xs font-bold text-white/60">No saved locations</p>
                  <p className="mt-1 text-[10px] text-white/35">Choose a point on the map or request browser location permission.</p>
                </div>
              )}
              {locations.map((location) => {
                const expanded = expandedLocationId === location.id;
                const current = preferences[location.id] ?? defaultPreferences(location);
                return (
                  <article key={location.id} className="rounded-2xl border border-white/10 bg-white/[0.025] p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        {editingLocationId === location.id ? (
                          <div className="flex gap-2">
                            <input value={editingName} onChange={(event) => setEditingName(event.target.value)} maxLength={60} className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/40 px-2 py-1.5 text-sm" />
                            <button type="button" onClick={() => void handleRename(location)} disabled={saving} className="rounded-lg bg-emerald-400 px-3 text-[9px] font-black uppercase text-black">Save</button>
                            <button type="button" onClick={() => setEditingLocationId(null)} className="rounded-lg border border-white/10 px-2 text-white/60"><X className="h-4 w-4" /></button>
                          </div>
                        ) : (
                          <button type="button" onClick={() => onFocusLocation(location)} className="flex items-center gap-2 text-left">
                            <MapPin className="h-4 w-4 shrink-0 text-emerald-400" />
                            <span className="truncate text-sm font-bold">{location.name}</span>
                          </button>
                        )}
                        <p className="mt-1 pl-6 text-[9px] text-white/40">{location.latitude.toFixed(5)}, {location.longitude.toFixed(5)}{location.description ? ` · ${location.description}` : ''}</p>
                        <p className="mt-1 pl-6 text-[8px] text-white/30">Saved {formatSavedLocationDate(location.created_at)} IST</p>
                      </div>
                      <div className="flex items-center gap-1">
                        <button type="button" title="Rename" onClick={() => { setEditingName(location.name); setEditingLocationId(location.id); }} className="rounded-lg p-2 text-white/40 hover:bg-white/10 hover:text-white"><span className="text-[8px] font-black uppercase">Rename</span></button>
                        <button type="button" title="Remove location" onClick={() => void handleDelete(location)} className="rounded-lg p-2 text-white/40 hover:bg-rose-400/10 hover:text-rose-300"><Trash2 className="h-4 w-4" /></button>
                        <button type="button" onClick={() => setExpandedLocationId(expanded ? null : location.id)} aria-label={expanded ? 'Collapse location' : 'Show alert settings'} className="rounded-lg p-2 text-white/40 hover:bg-white/10">
                          {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                        </button>
                      </div>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-2">
                      <LocationMetric label="Traffic" metric={location.latest_metrics?.traffic} />
                      <LocationMetric label="Air quality" metric={location.latest_metrics?.air_quality} />
                    </div>
                    {expanded && (
                      <div className="mt-4 border-t border-white/10 pt-4">
                        <div className="flex items-center justify-between">
                          <p className="text-[9px] font-black uppercase tracking-widest text-white/60">Personal alert settings</p>
                          <label className="flex items-center gap-2 text-[9px] font-bold text-white/50">
                            <input type="checkbox" checked={current.paused} onChange={(event) => updatePreference(location.id, { paused: event.target.checked })} />
                            Pause all
                          </label>
                        </div>
                        <div className="mt-3 grid gap-3 sm:grid-cols-3">
                          <label className="space-y-2 rounded-xl bg-black/20 p-3 text-[9px] text-white/60">
                            <span className="flex items-center gap-2"><input type="checkbox" checked={current.traffic_enabled} onChange={(event) => updatePreference(location.id, { traffic_enabled: event.target.checked })} /> Traffic threshold</span>
                            <span className="flex items-center gap-2"><input type="number" min={1} max={100} value={current.traffic_threshold} onChange={(event) => updatePreference(location.id, { traffic_threshold: Number(event.target.value) })} className="w-16 rounded border border-white/10 bg-black/40 px-2 py-1 text-white" /> % estimated congestion</span>
                          </label>
                          <label className="space-y-2 rounded-xl bg-black/20 p-3 text-[9px] text-white/60">
                            <span className="flex items-center gap-2"><input type="checkbox" checked={current.air_quality_enabled} onChange={(event) => updatePreference(location.id, { air_quality_enabled: event.target.checked })} /> Air quality threshold</span>
                            <span className="flex items-center gap-2"><input type="number" min={50} max={500} value={current.air_quality_threshold} onChange={(event) => updatePreference(location.id, { air_quality_threshold: Number(event.target.value) })} className="w-16 rounded border border-white/10 bg-black/40 px-2 py-1 text-white" /> AQI</span>
                          </label>
                          <label className="space-y-2 rounded-xl bg-black/20 p-3 text-[9px] text-white/60">
                            <span className="flex items-center gap-2"><input type="checkbox" checked={current.urbanpulse_enabled} onChange={(event) => updatePreference(location.id, { urbanpulse_enabled: event.target.checked })} /> Nearby UrbanPulse</span>
                            <span className="flex items-center gap-2"><input type="number" min={0.1} max={100} step={0.1} value={current.urbanpulse_radius_km} onChange={(event) => updatePreference(location.id, { urbanpulse_radius_km: Number(event.target.value) })} className="w-16 rounded border border-white/10 bg-black/40 px-2 py-1 text-white" /> km radius</span>
                          </label>
                        </div>
                        <button type="button" onClick={() => void savePreferences(location)} disabled={saving} className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-400/20 bg-emerald-400/10 px-3 py-2 text-[9px] font-black uppercase tracking-widest text-emerald-200 disabled:opacity-50">
                          <Check className="h-3.5 w-3.5" /> Save alert settings
                        </button>
                        <p className="mt-3 text-[9px] leading-relaxed text-white/35">Provider traffic and AQI alerts require configured credentials and fresh non-demo observations. UrbanPulse reports are public community submissions, not official verification.</p>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-[9px] font-bold uppercase tracking-widest text-white/40">{unreadCount} unread</p>
                <button type="button" onClick={handleMarkAllRead} disabled={unreadCount === 0} className="text-[9px] font-black uppercase tracking-widest text-emerald-300 disabled:text-white/20">Mark all read</button>
              </div>
              {alertsLoading && alerts.length === 0 && <p className="py-8 text-center text-xs text-white/40">Loading alert history…</p>}
              {!alertsLoading && alerts.length === 0 && <p className="rounded-2xl border border-dashed border-white/10 py-10 text-center text-xs text-white/40">No alerts yet. New matching events appear here after scheduled checks.</p>}
              {alerts.map((alert) => (
                <article key={alert.id} className={cn('rounded-2xl border p-4', alert.is_read ? 'border-white/5 bg-white/[0.02]' : 'border-emerald-400/20 bg-emerald-400/[0.04]')}>
                  <div className="flex items-start justify-between gap-3">
                    <button type="button" onClick={() => void markRead(alert)} className="min-w-0 text-left">
                      <div className="flex items-center gap-2">
                        {!alert.is_read && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />}
                        <span className="text-[8px] font-black uppercase tracking-widest text-emerald-300">{alertTypeLabel(alert.alert_type)} · {dataStatusLabel(alert.data_status)}</span>
                      </div>
                      <h3 className="mt-1 text-sm font-bold">{alert.title}</h3>
                      <p className="mt-1 text-[10px] leading-relaxed text-white/55">{alert.explanation}</p>
                      <p className="mt-2 text-[9px] text-white/30">{alert.location_name} · {formatSavedLocationDate(alert.created_at)} IST</p>
                      <p className="mt-1 text-[9px] text-white/30">Source: {alert.source}{alert.observed_at ? ` · Observed ${formatSavedLocationDate(alert.observed_at)} IST` : ''}</p>
                    </button>
                    <button type="button" onClick={() => void handleRemoveAlert(alert)} aria-label="Remove alert" className="rounded-lg p-2 text-white/35 hover:bg-rose-400/10 hover:text-rose-300"><Trash2 className="h-4 w-4" /></button>
                  </div>
                </article>
              ))}
              {nextOffset !== null && (
                <button type="button" onClick={() => void refreshAlerts(nextOffset, true)} disabled={alertsLoading} className="w-full rounded-xl border border-white/10 py-3 text-[9px] font-black uppercase tracking-widest text-white/55 disabled:opacity-50">
                  {alertsLoading ? 'Loading…' : 'Load more alerts'}
                </button>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
