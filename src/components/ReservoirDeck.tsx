import { useState, useMemo } from 'react';
import { motion } from 'motion/react';
import {
  Droplet,
  Clock,
  RefreshCw,
  Loader2,
  AlertTriangle,
  X,
  TrendingUp,
  Flame,
  CheckCircle,
  HelpCircle,
} from 'lucide-react';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
} from 'recharts';
import { cn } from '../lib/utils';
import type { ReservoirSummary, LakeReading, HistoricalReading, OverflowEvent } from '../lib/reservoirApi';
import { IconButton, Panel, PanelHeader } from './ui';
import { formatDate, formatDateTime } from '../lib/date';
import { reservoirStatusLabel } from '../lib/dataStatus';

// Get stock health color class
export function getStockColorClass(percent: number) {
  if (percent >= 90) return 'text-emerald-400';
  if (percent >= 70) return 'text-amber-400';
  return 'text-rose-400';
}

export function getStockBgClass(percent: number) {
  if (percent >= 90) return 'bg-emerald-500';
  if (percent >= 70) return 'bg-amber-500';
  return 'bg-rose-500';
}

export function getStockGlowClass(percent: number) {
  if (percent >= 90) return 'shadow-[0_0_20px_rgba(16,185,129,0.4)]';
  if (percent >= 70) return 'shadow-[0_0_20px_rgba(245,158,11,0.3)]';
  return 'shadow-[0_0_20px_rgba(244,63,94,0.4)]';
}

// ---------- Left deck: Summary statistics + lake selectors ----------

interface ReservoirControlPanelProps {
  summary: ReservoirSummary | null;
  selectedLakeName: string | null;
  onSelectLake: (name: string | null) => void;
  onTriggerScrape: () => void;
  isScraping: boolean;
  scrapeError: string | null;
  scrapeSuccess: boolean;
}

export function ReservoirControlPanel({
  summary,
  selectedLakeName,
  onSelectLake,
  onTriggerScrape,
  isScraping,
  scrapeError,
  scrapeSuccess,
}: ReservoirControlPanelProps) {
  if (!summary) {
    return (
      <Panel className="flex flex-col items-center justify-center space-y-4 border-white/5 h-[400px]">
        <Loader2 className="w-8 h-8 text-emerald-400 animate-spin" />
        <p className="text-xs text-white/50">Loading reservoir data...</p>
      </Panel>
    );
  }

  if (summary.sourceStatus === 'unavailable' || summary.readings.length === 0) {
    const unavailableMessage = summary.error?.includes('incompatible SAP iView')
      ? 'The official BMC daily reservoir report is temporarily unavailable. Please try again shortly.'
      : summary.error || 'The official BMC reservoir report could not be retrieved.';

    return (
      <Panel className="flex flex-col items-center justify-center space-y-4 border-rose-500/20 bg-rose-500/5 min-h-[320px] text-center">
        <AlertTriangle className="w-8 h-8 text-rose-400" />
        <div>
          <p className="text-xs font-black uppercase tracking-widest text-rose-400">Live Data Unavailable</p>
          <p className="text-[10px] text-white/45 mt-2 max-w-[220px]">{unavailableMessage}</p>
          <p className="text-[9px] text-white/25 mt-2 max-w-[220px]">
            Source: BMC Hydraulic Engineer&apos;s Department
          </p>
        </div>
        <button onClick={onTriggerScrape} disabled={isScraping} className="ui-button-secondary">
          <RefreshCw className={cn("w-3 h-3", isScraping && "animate-spin")} />
          <span>Retry Refresh</span>
        </button>
      </Panel>
    );
  }

  const {
    lastUpdated,
    daysSinceUpdate,
    dailyDemandML,
    totalUsefulStorageML,
    totalUsefulCapacityML,
    overallUsefulStoragePercent,
    daysOfSupply,
    readings,
  } = summary;

  // Freshness status
  const isFresh = summary.sourceStatus === 'live';
  const sourceStatus = reservoirStatusLabel(summary.sourceStatus);
  const updatedLabel = lastUpdated ? `${formatDateTime(lastUpdated).replace(' ', ' · ')} IST` : '—';

  return (
    <Panel className="flex flex-col space-y-5 border-white/5 overflow-y-auto max-h-[calc(100vh-12rem)] scrollbar-thin">
      <PanelHeader icon={Droplet} title="Water Reservoir Tracker" status={sourceStatus} statusTone={isFresh ? 'emerald' : 'amber'} />

      {/* Freshness Status Banner (non-alarming style) */}
      <div className={cn(
        "glass rounded-2xl p-3 border border-white/5 flex items-center space-x-3 transition-colors",
        isFresh ? "bg-emerald-500/5 border-emerald-500/10" : "bg-amber-500/5 border-amber-500/10"
      )}>
        <Clock className={cn("w-4 h-4 flex-shrink-0", isFresh ? "text-emerald-400" : "text-amber-400")} />
        <div className="text-left leading-tight">
          <p className="text-[9px] font-black uppercase tracking-widest text-white/40">Data Freshness</p>
          <p className="text-[10px] font-medium text-white/80 mt-0.5">
            {isFresh
              ? `Live report · ${updatedLabel}`
              : `Last updated ${updatedLabel} · ${daysSinceUpdate} days ago · cached`}
          </p>
        </div>
      </div>

      {/* Citywide Summary Metrics */}
      <div className="grid grid-cols-2 gap-4">
        <div className="ui-card relative overflow-hidden">
          <div className="absolute top-2 right-2 opacity-10">
            <Droplet className="w-8 h-8 text-emerald-400" />
          </div>
          <p className="text-[8px] font-black text-white/40 uppercase tracking-widest mb-1">Citywide Stock</p>
          <div className="flex items-baseline space-x-1">
            <p className={cn("text-3xl font-black tracking-tighter leading-none", getStockColorClass(overallUsefulStoragePercent))}>
              {overallUsefulStoragePercent.toFixed(2)}%
            </p>
          </div>
          <p className="text-[8px] text-white/30 mt-2">
            {totalUsefulStorageML.toLocaleString()} / {totalUsefulCapacityML.toLocaleString()} ML
          </p>
        </div>

        <div className="ui-card relative overflow-hidden">
          <div className="absolute top-2 right-2 opacity-10">
            <TrendingUp className="w-8 h-8 text-emerald-400" />
          </div>
          <p className="text-[8px] font-black text-white/40 uppercase tracking-widest mb-1">Days of Supply</p>
          <p className="flex items-baseline gap-1 text-3xl font-black text-white tracking-tighter leading-none">
            {Math.floor(daysOfSupply)}
            <span className="text-[10px] font-bold text-white/40 uppercase tracking-widest">Days</span>
          </p>
          <p className="text-[8px] text-white/30 mt-2">
            Demand: {dailyDemandML.toLocaleString()} ML/day
          </p>
        </div>
      </div>

      {/* 7 Water Supply Lakes List */}
      <div className="space-y-3">
        <h3 className="text-[9px] font-black uppercase tracking-[0.2em] text-white/40">
          Supply Reservoirs
        </h3>
        
        <div className="space-y-2">
          {readings.map((lake) => {
            const isSelected = selectedLakeName === lake.reservoirName;
            return (
              <button
                key={lake.reservoirName}
                onClick={() => onSelectLake(isSelected ? null : lake.reservoirName)}
                className={cn(
                  "w-full flex flex-col p-3 rounded-2xl transition-all duration-300 border text-left group",
                  isSelected
                    ? "bg-emerald-500/10 border-emerald-500/30 shadow-[0_0_20px_rgba(16,185,129,0.05)]"
                    : "hover:bg-white/5 border-transparent"
                )}
              >
                <div className="flex items-center justify-between w-full mb-2">
                  <div className="flex items-center space-x-2">
                    <div className={cn("w-1.5 h-1.5 rounded-full", getStockBgClass(lake.percentage), getStockGlowClass(lake.percentage))} />
                    <span className={cn(
                      "text-xs font-black uppercase tracking-wider",
                      isSelected ? "text-white" : "text-white/60 group-hover:text-white"
                    )}>
                      {lake.reservoirName}
                    </span>
                  </div>
                  <span className={cn("text-xs font-black", getStockColorClass(lake.percentage))}>
                    {lake.percentage.toFixed(2)}%
                  </span>
                </div>

                {/* Progress bar */}
                <div className="w-full bg-white/5 h-1.5 rounded-full overflow-hidden mb-1">
                  <div
                    className={cn("h-full rounded-full transition-all duration-500", getStockBgClass(lake.percentage))}
                    style={{ width: `${lake.percentage}%` }}
                  />
                </div>

                <div className="flex items-center justify-between text-[8px] text-white/30 font-bold uppercase tracking-wider w-full mt-1">
                  <span>{lake.storageML.toLocaleString()} / {lake.capacityML.toLocaleString()} ML</span>
                  {lake.change24h !== null ? (
                    <span className="flex items-center text-sky-400">
                      <TrendingUp className="w-2 h-2 mr-0.5" />
                      {lake.change24h > 0 ? '↑ Rising' : lake.change24h < 0 ? '↓ Falling' : '→ Stable'}
                    </span>
                  ) : (
                    <span className="text-white/25">— No 24h change</span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Manual Trigger / Admin Box */}
      <div className="pt-4 border-t border-white/5 flex flex-col space-y-3">
        <div className="flex items-center justify-between text-[9px] font-black uppercase tracking-[0.2em] text-white/40">
          <span>Scraper Actions</span>
          <span className="text-[8px] font-bold text-white/20 italic">6 AM Daily</span>
        </div>

        {scrapeError && (
          <div className="glass rounded-xl p-2.5 border-rose-500/20 bg-rose-500/5 flex items-start space-x-2">
            <AlertTriangle className="w-3.5 h-3.5 text-rose-400 flex-shrink-0 mt-0.5" />
            <p className="text-[9px] text-rose-300/80 leading-relaxed">{scrapeError}</p>
          </div>
        )}

        {scrapeSuccess && (
          <div className="glass rounded-xl p-2.5 border-emerald-500/20 bg-emerald-500/5 flex items-start space-x-2">
            <CheckCircle className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0 mt-0.5" />
            <p className="text-[9px] text-emerald-300/80 leading-relaxed">Successfully triggered scrape! Data updated.</p>
          </div>
        )}

        <button
          onClick={onTriggerScrape}
          disabled={isScraping}
          className={cn(
            "ui-button-secondary w-full",
            isScraping 
              ? "bg-white/5 text-white/20 cursor-not-allowed" 
              : ""
          )}
        >
          {isScraping ? (
            <>
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>Fetching Live Stock Report...</span>
            </>
          ) : (
            <>
              <RefreshCw className="w-3 h-3" />
              <span>Refresh BMC Report</span>
            </>
          )}
        </button>
      </div>
    </Panel>
  );
}

// ---------- Right deck: Historical Area Chart + Overflow comparison ----------

interface ReservoirResultsPanelProps {
  selectedLake: LakeReading | null;
  citywidePercentage?: number | null;
  lastUpdated?: string | null;
  history: HistoricalReading[];
  overflowEvents?: OverflowEvent[];
  historyDays: number;
  setHistoryDays: (days: number) => void;
  isLoadingHistory: boolean;
  onClose: () => void;
}

function buildDemoTrendSeries(
  days: number,
  anchorPercent: number,
  anchorDateIso: string | null | undefined,
  seedKey: string,
): HistoricalReading[] {
  const clampedAnchor = Math.max(5, Math.min(100, Number.isFinite(anchorPercent) ? anchorPercent : 75));
  const parsedEnd = anchorDateIso ? new Date(anchorDateIso) : new Date();
  const endDate = Number.isFinite(parsedEnd.getTime()) ? parsedEnd : new Date();
  const hashOffset = Array.from(seedKey).reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const points: HistoricalReading[] = [];
  const startPercent = Math.max(8, Math.min(98, clampedAnchor + ((hashOffset % 15) - 7)));

  for (let i = days - 1; i >= 0; i -= 1) {
    const pointDate = new Date(endDate);
    pointDate.setUTCDate(endDate.getUTCDate() - i);
    const progress = (days - 1 - i) / Math.max(1, days - 1);
    const seasonalWave = Math.sin((progress * Math.PI * 2) + (hashOffset % 5)) * 2.2;
    const interpolated = startPercent + (clampedAnchor - startPercent) * progress + seasonalWave;
    const percent = i === 0 ? clampedAnchor : Math.max(0, Math.min(100, Number(interpolated.toFixed(2))));
    points.push({
      date: pointDate.toISOString().slice(0, 10),
      percent_stock: percent,
      content_ml: 0,
      rainfall_mm_24hr: 0,
    });
  }
  return points;
}

export function ReservoirResultsPanel({
  selectedLake,
  citywidePercentage = null,
  lastUpdated = null,
  history,
  historyDays,
  setHistoryDays,
  isLoadingHistory,
  onClose,
}: ReservoirResultsPanelProps) {
  const isRecordedHistory = history.length >= 2;
  const chartData = useMemo(() => {
    if (isRecordedHistory) return history;
    const anchor = selectedLake?.percentage ?? citywidePercentage ?? 75;
    const anchorDate = history[0]?.date ?? selectedLake?.lastUpdated ?? lastUpdated;
    const seedKey = selectedLake?.reservoirName ?? 'Citywide';
    return buildDemoTrendSeries(historyDays, anchor, anchorDate, seedKey);
  }, [citywidePercentage, history, historyDays, isRecordedHistory, lastUpdated, selectedLake]);

  const trendSection = (
    <div className="flex flex-col space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center space-x-2 min-w-0">
          <TrendingUp className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="text-[9px] font-black text-white/60 uppercase tracking-[0.2em] truncate">
            Stock Trend Curve
          </span>
        </div>
        <div className="glass rounded-lg p-0.5 flex border-white/5 shrink-0">
          <button
            type="button"
            onClick={() => setHistoryDays(30)}
            className={cn(
              "px-2.5 py-1 rounded text-[8px] font-black uppercase tracking-widest transition-all",
              historyDays === 30 ? "bg-emerald-500 text-black" : "text-white/40 hover:text-white/80"
            )}
          >
            30d
          </button>
          <button
            type="button"
            onClick={() => setHistoryDays(90)}
            className={cn(
              "px-2.5 py-1 rounded text-[8px] font-black uppercase tracking-widest transition-all",
              historyDays === 90 ? "bg-emerald-500 text-black" : "text-white/40 hover:text-white/80"
            )}
          >
            90d
          </button>
        </div>
      </div>

      <div className="w-full h-44 min-h-[176px] min-w-0 glass rounded-2xl border-white/5 p-2 flex items-center justify-center overflow-hidden">
        {isLoadingHistory ? (
          <div className="flex items-center space-x-2">
            <Loader2 className="w-4 h-4 text-emerald-400 animate-spin" />
            <span className="text-[10px] text-white/40">Loading history...</span>
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart
              data={chartData}
              margin={{ top: 5, right: 5, left: -25, bottom: 0 }}
            >
              <defs>
                <linearGradient id="colorStock" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={isRecordedHistory ? "#10b981" : "#f59e0b"} stopOpacity={0.4}/>
                  <stop offset="95%" stopColor={isRecordedHistory ? "#10b981" : "#f59e0b"} stopOpacity={0.0}/>
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.03)" vertical={false} />
              <XAxis
                dataKey="date"
                tick={{ fill: 'rgba(255,255,255,0.3)', fontSize: 7, fontWeight: 900 }}
                axisLine={false}
                tickLine={false}
                minTickGap={24}
                interval="preserveStartEnd"
                tickFormatter={(v) => formatDate(String(v))}
              />
              <YAxis
                tick={{ fill: 'rgba(255,255,255,0.3)', fontSize: 7, fontWeight: 900 }}
                domain={[0, 100]}
                axisLine={false}
                tickLine={false}
              />
              <RechartsTooltip
                contentStyle={{
                  backgroundColor: '#0a0a0a',
                  borderColor: 'rgba(255,255,255,0.1)',
                  borderRadius: '0.75rem',
                  fontSize: '9px',
                  fontWeight: 900,
                  color: '#fff',
                  fontFamily: 'Inter, sans-serif'
                }}
                labelFormatter={(label) => `Date: ${formatDate(String(label))}`}
                formatter={(value: any, name: string) => {
                  if (name === "percent_stock") return [`${value}%`, isRecordedHistory ? "Stock Level" : "Estimated Stock"];
                  if (name === "rainfall_mm_24hr") return [`${value} mm`, "Daily Rain"];
                  return [value, name];
                }}
              />
              <Area
                type="monotone"
                dataKey="percent_stock"
                stroke={isRecordedHistory ? "#10b981" : "#f59e0b"}
                strokeWidth={2}
                fillOpacity={1}
                fill="url(#colorStock)"
              />
            </AreaChart>
          </ResponsiveContainer>
        )}
      </div>

      {!isRecordedHistory && (
        <p className="text-[9px] text-amber-200/65 leading-relaxed">
          {selectedLake ? selectedLake.reservoirName : 'Citywide'} {historyDays}d estimated trend anchored to the latest reading. Recorded daily history accumulates as reports are scraped.
        </p>
      )}
    </div>
  );

  return (
    <Panel className="flex flex-col h-full border-white/5 shadow-2xl relative overflow-y-auto max-h-[calc(100vh-12rem)] scrollbar-thin">
      {/* 1. Lake Detail Panel State */}
      {selectedLake ? (
        <div className="flex flex-col h-full space-y-6">
          <PanelHeader
            icon={Droplet}
            title="Reservoir"
            status={`${selectedLake.percentage.toFixed(2)}% stocked`}
            statusTone={selectedLake.percentage >= 90 ? 'emerald' : selectedLake.percentage >= 70 ? 'amber' : 'rose'}
            actions={<IconButton onClick={onClose} label="Close reservoir inspector"><X className="w-4 h-4" /></IconButton>}
          />

          <div>
            <h4 className="text-[10px] font-black text-white/40 uppercase tracking-widest mb-1 italic">Selected Lake</h4>
            <h2 className="text-2xl font-black tracking-tighter text-white uppercase italic leading-none">
              {selectedLake.reservoirName}
            </h2>
          </div>

          {/* Quick Metrics Grid */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="col-span-2 min-w-0 glass rounded-xl p-3 border-white/5 flex items-end justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[8px] font-black text-white/40 uppercase tracking-widest block mb-1">Reservoir Stock</span>
                <p className="text-lg font-black text-white leading-none tabular-nums">
                  {Math.round(selectedLake.storageML).toLocaleString()}
                  <span className="text-[9px] font-bold text-white/40 uppercase tracking-widest ml-1">ML</span>
                </p>
              </div>
              <span className="text-[9px] text-white/40 font-bold tabular-nums shrink-0">
                Cap: {Math.round(selectedLake.capacityML).toLocaleString()} ML
              </span>
            </div>
            <div className="min-w-0 glass rounded-xl p-3 border-white/5">
              <span className="text-[8px] font-black text-white/40 uppercase tracking-widest block mb-1">Fill Level</span>
              <p className={cn("text-base font-black leading-none tabular-nums", getStockColorClass(selectedLake.percentage))}>
                {selectedLake.percentage.toFixed(2)}%
              </p>
            </div>
            <div className="min-w-0 glass rounded-xl p-3 border-white/5">
              <span className="text-[8px] font-black text-white/40 uppercase tracking-widest block mb-1">24h Rain</span>
              <p className="text-base font-black text-sky-400 leading-none tabular-nums">
                {selectedLake.rainfall24h ?? '—'}
                <span className="text-[8px] font-bold text-white/40 uppercase tracking-widest ml-1">mm</span>
              </p>
            </div>
          </div>

          {/* Always-visible Stock Trend Curve */}
          {trendSection}
        </div>
      ) : (
        // 2. Default State: Citywide Stock Trend Curve
        <div className="flex flex-col h-full space-y-6">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="text-[10px] font-black text-white/40 uppercase tracking-widest mb-1 italic">Water Security</h4>
              <h2 className="text-xl font-black tracking-tighter text-white uppercase italic leading-none">
                Citywide Stock Trend
              </h2>
            </div>
          </div>

          {/* Always-visible Citywide Stock Trend Curve */}
          {trendSection}

          <div className="flex items-center space-x-2 text-[9px] text-white/30 italic pt-1">
            <HelpCircle className="w-3.5 h-3.5 flex-shrink-0" />
            <span>Select a lake marker or list item to inspect lake-level trend curves.</span>
          </div>
        </div>
      )}
    </Panel>
  );
}
