import { useEffect, useMemo, useState } from 'react';
import { Marker, Popup, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import { formatUrbanPulseDate, PULSE_CATEGORIES, type UrbanPulseReport, type PulseStatus } from '../lib/urbanPulseApi';

const draftPinIcon = L.divIcon({
  className: 'urbanpulse-draft-marker',
  html: '<div style="width:24px;height:24px;background:#34d399;border:3px solid white;border-radius:50%;box-shadow:0 0 20px #34d399;position:relative"><div style="position:absolute;inset:-8px;border:1px solid #34d399;border-radius:50%;opacity:.65"></div></div>',
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});

const statusLabels: Record<PulseStatus, string> = {
  SUBMITTED: 'Submitted',
  UNDER_REVIEW: 'Under Review',
  ACKNOWLEDGED: 'Acknowledged',
  IN_PROGRESS: 'In Progress',
  RESOLVED: 'Resolved',
  REJECTED: 'Rejected',
};

interface Props {
  reports: UrbanPulseReport[];
  focus: UrbanPulseReport | null;
  draftLocation: { latitude: number; longitude: number; location_name?: string } | null;
  onSelect: (report: UrbanPulseReport) => void;
}

function ClusterZoomListener({ onZoom }: { onZoom: (zoom: number) => void }) {
  const map = useMap();
  useMapEvents({
    zoomend: () => onZoom(map.getZoom()),
  });
  return null;
}

function UrbanPulseMapFocus({ report }: { report: UrbanPulseReport | null }) {
  const map = useMap();
  useEffect(() => {
    if (!report) return;
    map.flyTo([report.latitude, report.longitude], Math.max(map.getZoom(), 15), {
      animate: true,
      duration: 0.7,
    });
  }, [map, report]);
  return null;
}

function UrbanPulseDraftPin({ location }: { location: Props['draftLocation'] }) {
  const map = useMap();
  useEffect(() => {
    if (!location) return;
    map.flyTo([location.latitude, location.longitude], Math.max(map.getZoom(), 15), {
      animate: true,
      duration: 0.6,
    });
  }, [location, map]);
  if (!location) return null;
  return (
    <Marker position={[location.latitude, location.longitude]} title="Selected report location" icon={draftPinIcon}>
      <Popup className="urban-popup">
        <div className="min-w-[180px] rounded-xl bg-[#090d0b] p-3 text-white">
          <p className="text-[9px] font-black uppercase tracking-widest text-emerald-300">Report location preview</p>
          <p className="mt-2 text-[10px]">{location.location_name || `${location.latitude.toFixed(6)}, ${location.longitude.toFixed(6)}`}</p>
        </div>
      </Popup>
    </Marker>
  );
}

export default function UrbanPulseMapLayer({ reports, focus, draftLocation, onSelect }: Props) {
  const map = useMap();
  const [zoom, setZoom] = useState(map.getZoom());
  const markers = useMemo(() => {
    const uniqueReports = Array.from(new Map(reports.map((report) => [report.id, report])).values());
    const cellSize = zoom < 11 ? 0.1 : zoom < 12 ? 0.05 : zoom < 13 ? 0.02 : zoom < 14 ? 0.01 : zoom < 15 ? 0.004 : 0;
    if (!cellSize) return uniqueReports.map((report) => ({ key: report.id, reports: [report] }));

    const clusters = new Map<string, UrbanPulseReport[]>();
    for (const report of uniqueReports) {
      const key = `${Math.floor(report.latitude / cellSize)}:${Math.floor(report.longitude / cellSize)}`;
      const cluster = clusters.get(key);
      if (cluster) cluster.push(report);
      else clusters.set(key, [report]);
    }
    return Array.from(clusters.entries()).map(([key, clusteredReports]) => ({ key, reports: clusteredReports }));
  }, [reports, zoom]);

  return (
    <>
      <ClusterZoomListener onZoom={setZoom} />
      <UrbanPulseMapFocus report={focus} />
      <UrbanPulseDraftPin location={draftLocation} />
      {markers.map(({ key, reports: clusteredReports }) => {
        const first = clusteredReports[0];
        const category = PULSE_CATEGORIES.find((item) => item.id === first.category) ?? PULSE_CATEGORIES[9];
        const color = clusteredReports.length > 1 ? '#34d399' : category.color;
        const isCluster = clusteredReports.length > 1;
        const icon = L.divIcon({
          className: 'urbanpulse-map-marker',
          html: `<div style="width:${isCluster ? 32 : 22}px;height:${isCluster ? 32 : 22}px;background:${color};border:2px solid rgba(255,255,255,.92);border-radius:50%;box-shadow:0 0 16px ${color}aa;display:flex;align-items:center;justify-content:center;color:#07110d;font:bold 10px sans-serif">${isCluster ? clusteredReports.length : ''}</div>`,
          iconSize: isCluster ? [32, 32] : [22, 22],
          iconAnchor: isCluster ? [16, 16] : [11, 11],
        });
        const latitude = clusteredReports.reduce((sum, report) => sum + report.latitude, 0) / clusteredReports.length;
        const longitude = clusteredReports.reduce((sum, report) => sum + report.longitude, 0) / clusteredReports.length;
        return (
          <Marker
            key={key}
            position={[latitude, longitude]}
            title={isCluster
              ? `${clusteredReports.length} UrbanPulse reports nearby`
              : `UrbanPulse report: ${first.title}, ${category.label}, ${statusLabels[first.status]}`}
            icon={icon}
            eventHandlers={{
              click: (event) => {
                event.originalEvent.stopPropagation();
                if (isCluster) map.flyTo([latitude, longitude], Math.min(18, zoom + 2), { animate: true, duration: 0.5 });
              },
            }}
          >
            <Popup className="urban-popup">
              <div className="min-w-[220px] space-y-3 rounded-xl bg-[#090d0b] p-3 text-white">
                {clusteredReports.slice(0, 5).map((report) => {
                  const itemCategory = PULSE_CATEGORIES.find((item) => item.id === report.category) ?? PULSE_CATEGORIES[9];
                  return (
                    <button key={report.id} type="button" onClick={(event) => { event.stopPropagation(); onSelect(report); }} className="block w-full border-b border-white/10 pb-2 text-left last:border-0 last:pb-0">
                      <span className="block text-[8px] font-black uppercase tracking-wider" style={{ color: itemCategory.color }}>{itemCategory.label}</span>
                      <span className="mt-1 block text-[11px] font-bold">{report.title}</span>
                      <span className="mt-1 block text-[9px] leading-relaxed text-white/65">{report.description.length > 120 ? `${report.description.slice(0, 117).trimEnd()}…` : report.description}</span>
                      <span className="mt-1 block text-[8px] text-white/40">{report.location_name || `${report.latitude.toFixed(5)}, ${report.longitude.toFixed(5)}`}</span>
                      <span className="mt-1 block text-[9px] text-white/55">{statusLabels[report.status]} · {report.support_count} support</span>
                      <span className="mt-1 block text-[8px] text-white/35">{formatUrbanPulseDate(report.created_at)} IST</span>
                    </button>
                  );
                })}
                {clusteredReports.length > 5 && <p className="text-[8px] text-emerald-200/70">{clusteredReports.length} reports in this cluster · zoom in to separate locations.</p>}
              </div>
            </Popup>
          </Marker>
        );
      })}
    </>
  );
}
