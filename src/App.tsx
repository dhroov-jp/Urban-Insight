import React, { Suspense, lazy, useCallback, useState, useMemo, useEffect, useRef } from 'react';
import { MapContainer, TileLayer, Marker, Popup, ZoomControl, useMapEvents, useMap } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import L from 'leaflet';
import Papa from 'papaparse';
import { 
  Activity, 
  Wind, 
  Users, 
  ShieldAlert, 
  Upload, 
  Filter, 
  Layers, 
  ChevronRight,
  ChevronLeft,
  Database,
  Bell,
  Search,
  X,
  Cpu,
  Globe,
  Zap,
  Terminal,
  Maximize2,
  Settings,
  AlertTriangle,
  Download,
  Clock,
  TrendingUp,
  HardHat,
  Droplet,
  Loader2,
  ArrowLeftRight,
  Car,
  Train,
  Footprints,
  Bike,
  Bus,
  CalendarDays,
  MessageCircle,
  MapPin,
  FileText,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn } from './lib/utils';
import { DataPoint, URBAN_LAYERS, INITIAL_DATA } from './types';
import HeatmapLayer from './components/HeatmapLayer';
import DrawAOILayer from './components/DrawAOILayer';
import RegionalAreaLayer from './components/RegionalAreaLayer';
import ConstructionChangeLayer from './components/ConstructionChangeLayer';
import { MapSearchMarker } from './components/MapSearchMarker';
import { checkConstructionActivity, ConstructionApiError, type ConstructionCheckResponse } from './lib/constructionApi';
import { POPULATION_DENSITY_REFERENCE, fetchAQI, fetchTrafficFlowTomTom, fetchStaticLayers } from './lib/api';

// Reservoir tracking imports
import {
  fetchReservoirCurrent,
  fetchReservoirHistory,
  fetchOverflowEvents,
  triggerManualScrape,
  type ReservoirSummary,
  type LakeReading,
  type HistoricalReading,
  type OverflowEvent
} from './lib/reservoirApi';
import { checkLightingAdequacy, type LightingCheckResponse } from './lib/lightingApi';
import { geocodeLocation, type GeocodingResult } from './lib/geocoding';
import { formatDate, formatDateTime } from './lib/date';
import { predictTravel, type TravelMode, type TravelPredictionResponse } from './lib/travelApi';
import { isLatestSelectionRequest, selectionRequestKey } from './lib/selectionRequest';
import { providerStatusLabel } from './lib/dataStatus';
import { Moon } from 'lucide-react';
import UrbanPulsePanel from './components/UrbanPulsePanel';
import { setAnonymousSessionIdProvider } from './lib/apiClient';
import { createAnonymousSession, type AnonymousSession } from './lib/anonymousSession';
import UrbanPulseMapLayer from './components/UrbanPulseMapLayer';
import type { UrbanPulseReport } from './lib/urbanPulseApi';
import SavedLocationsPanel, { type SavedPoint } from './components/SavedLocationsPanel';
import {
  appendRegionalArea,
  createRegionalAreaId,
  MAX_REGIONAL_AREAS,
  type RegionalArea,
} from './lib/regionalMatrix';

const ReportsPanel = lazy(() => import('./components/ReportsPanel'));
const RegionalMatrixPanel = lazy(() => import('./components/RegionalMatrixPanel'));
const ConstructionControlPanel = lazy(() => import('./components/ConstructionDeck').then(module => ({ default: module.ConstructionControlPanel })));
const ConstructionResultsPanel = lazy(() => import('./components/ConstructionDeck').then(module => ({ default: module.ConstructionResultsPanel })));
const LightingControlPanel = lazy(() => import('./components/LightingDeck').then(module => ({ default: module.LightingControlPanel })));
const LightingResultsPanel = lazy(() => import('./components/LightingDeck').then(module => ({ default: module.LightingResultsPanel })));
const ReservoirControlPanel = lazy(() => import('./components/ReservoirDeck').then(module => ({ default: module.ReservoirControlPanel })));
const ReservoirResultsPanel = lazy(() => import('./components/ReservoirDeck').then(module => ({ default: module.ReservoirResultsPanel })));

// Fix Leaflet marker icon issue
// @ts-ignore
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
  iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
});

const formatTravelDate = (value: string) => {
  const [year, month, day] = value.split('-');
  return `${day}-${month}-${year}`;
};

const formatSourceTimestamp = (value?: string | null) =>
  value ? `${formatDateTime(value)} IST` : 'Not provided';

type ViewState = 'landing' | 'map' | 'categories' | 'regional' | 'travel';
type ModuleState = 'urban' | 'construction' | 'reservoirs' | 'lighting';

interface AppHistoryState {
  view: ViewState;
  activeModule: ModuleState;
}

const getAppHistoryState = (): AppHistoryState => {
  const state = window.history.state?.urbanInsight as Partial<AppHistoryState> | undefined;
  const views: ViewState[] = ['landing', 'map', 'categories', 'regional', 'travel'];
  const modules: ModuleState[] = ['urban', 'construction', 'reservoirs', 'lighting'];

  return {
    view: state?.view && views.includes(state.view) ? state.view : 'landing',
    activeModule: state?.activeModule && modules.includes(state.activeModule) ? state.activeModule : 'urban',
  };
};

const formatTravelDuration = (seconds: number) => {
  const minutes = Math.round(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
};

const formatTravelDateTime = (value: string, includeDate = false) => {
  const date = new Date(value);
  return date.toLocaleString('en-IN', {
    ...(includeDate ? { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
};

interface MapEventsProps {
  onMapClick: (lat: number, lng: number) => void;
}

const MapEvents = ({ onMapClick }: MapEventsProps) => {
  useMapEvents({
    click(e) {
      onMapClick(e.latlng.lat, e.latlng.lng);
    },
  });
  return null;
};

const SavedLocationMapFocus = ({ point }: { point: SavedPoint | null }) => {
  const map = useMap();
  useEffect(() => {
    if (point) map.flyTo([point.latitude, point.longitude], Math.max(map.getZoom(), 14), { duration: 0.8 });
  }, [map, point]);
  return point ? (
    <Marker position={[point.latitude, point.longitude]}>
      <Popup>
        <div className="text-xs font-bold">Saved location</div>
      </Popup>
    </Marker>
  ) : null;
};

const MapResizeHandler = () => {
  const map = useMap();
  useEffect(() => {
    const handleResize = () => {
      map.invalidateSize();
    };
    handleResize();
    const timer1 = setTimeout(handleResize, 150);
    const timer2 = setTimeout(handleResize, 500);
    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    window.visualViewport?.addEventListener('resize', handleResize);
    const observer = new ResizeObserver(handleResize);
    observer.observe(map.getContainer());
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
      window.visualViewport?.removeEventListener('resize', handleResize);
      observer.disconnect();
      clearTimeout(timer1);
      clearTimeout(timer2);
    };
  }, [map]);
  return null;
};

export default function App() {
  const [anonymousSession, setAnonymousSession] = useState<AnonymousSession | null>(null);
  const [sessionLoading, setSessionLoading] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const sessionAbortRef = useRef<AbortController | null>(null);

  const initializeAnonymousSession = useCallback(async () => {
    sessionAbortRef.current?.abort();
    const controller = new AbortController();
    sessionAbortRef.current = controller;
    setSessionLoading(true);
    setSessionError(null);
    setAnonymousSession(null);
    setAnonymousSessionIdProvider(null);
    try {
      const session = await createAnonymousSession(controller.signal);
      if (controller.signal.aborted) return;
      setAnonymousSession(session);
      setAnonymousSessionIdProvider(() => session.session_id);
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
      setSessionError(error instanceof Error ? error.message : 'Unable to assign anonymous session.');
    } finally {
      if (!controller.signal.aborted) setSessionLoading(false);
    }
  }, []);

  useEffect(() => {
    void initializeAnonymousSession();
    return () => {
      sessionAbortRef.current?.abort();
      setAnonymousSessionIdProvider(null);
    };
  }, [initializeAnonymousSession]);
  const initialHistoryState = getAppHistoryState();
  const [view, setView] = useState<ViewState>(initialHistoryState.view);
  const [activeLayerId, setActiveLayerId] = useState<string>('traffic');
  const [datasets, setDatasets] = useState<Record<string, DataPoint[]>>(INITIAL_DATA);
  const [regionalAreas, setRegionalAreas] = useState<RegionalArea[]>([]);
  const [regionalSelectionMode, setRegionalSelectionMode] = useState<'map' | 'draw' | null>(null);
  const [regionalSelectionError, setRegionalSelectionError] = useState<string | null>(null);
  const [clickedPoint, setClickedPoint] = useState<{ lat: number, lng: number, label: string, value: number } | null>(null);
  const [threshold, setThreshold] = useState<number>(0);
  const [selectedPoint, setSelectedPoint] = useState<DataPoint | null>(null);
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchSuggestions, setSearchSuggestions] = useState<GeocodingResult[]>([]);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(-1);
  const [isSearchLoading, setIsSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchedLocation, setSearchedLocation] = useState<GeocodingResult | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Record<string, string>>({});
  const [criticalAlerts, setCriticalAlerts] = useState<Array<{ layer: string; location: string; value: number; unit: string }>>([]);
  const [aiInsight, setAiInsight] = useState<string>('');
  const [isLoadingInsight, setIsLoadingInsight] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);
  const [reportContent] = useState('');
  const [uploadedRowCount, setUploadedRowCount] = useState<number>(0);
  const [showUploadSuccess, setShowUploadSuccess] = useState(false);

  // --- Construction Activity Monitoring module state ---
  const [activeModule, setActiveModule] = useState<ModuleState>(initialHistoryState.activeModule);
  const [constructionAOI, setConstructionAOI] = useState<GeoJSON.Polygon | null>(null);
  const [isCheckingConstruction, setIsCheckingConstruction] = useState(false);
  const [constructionResult, setConstructionResult] = useState<ConstructionCheckResponse | null>(null);

  const [constructionError, setConstructionError] = useState<string | null>(null);
  const [lookbackDays, setLookbackDays] = useState(60);
  const [baselineOffsetDays, setBaselineOffsetDays] = useState(180);
  const [maxCloudCover, setMaxCloudCover] = useState(20);

  // --- Reservoir Tracking module state ---
  const [reservoirSummary, setReservoirSummary] = useState<ReservoirSummary | null>(null);
  const [selectedLakeName, setSelectedLakeName] = useState<string | null>(null);
  const [reservoirHistory, setReservoirHistory] = useState<HistoricalReading[]>([]);
  const [reservoirOverflows, setReservoirOverflows] = useState<OverflowEvent[]>([]);
  const [reservoirHistoryDays, setReservoirHistoryDays] = useState<number>(90);
  const [isLoadingReservoirHistory, setIsLoadingReservoirHistory] = useState<boolean>(false);
  const [isScrapingReservoir, setIsScrapingReservoir] = useState<boolean>(false);
  const [scrapeReservoirError, setScrapeReservoirError] = useState<string | null>(null);
  const [scrapeReservoirSuccess, setScrapeReservoirSuccess] = useState<boolean>(false);
  const [reservoirError, setReservoirError] = useState<string | null>(null);

  // --- Reverse Geocoding Map Click state & refs ---
  const [isGeocoding, setIsGeocoding] = useState<boolean>(false);
  const geocodeCacheRef = useRef<Record<string, string>>({});
  const geocodeTimeoutRef = useRef<any>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const searchAbortControllerRef = useRef<AbortController | null>(null);
  const constructionAbortControllerRef = useRef<AbortController | null>(null);
  const selectedLocationRequestKeyRef = useRef<string | null>(null);

  // --- Live & static urban layers state ---
  const [trafficData, setTrafficData] = useState<any>(null);
  const [aqiData, setAqiData] = useState<any>(null);
  const [staticLayersData, setStaticLayersData] = useState<any>(null);

  const [isTrafficLoading, setIsTrafficLoading] = useState<boolean>(false);
  const [isAqiLoading, setIsAqiLoading] = useState<boolean>(false);
  const [isStaticLoading, setIsStaticLoading] = useState<boolean>(false);

  const [trafficError, setTrafficError] = useState<string | null>(null);
  const [aqiError, setAqiError] = useState<string | null>(null);
  const [staticError, setStaticError] = useState<string | null>(null);

  const [lightingResult, setLightingResult] = useState<LightingCheckResponse | null>(null);
  const [isLightingLoading, setIsLightingLoading] = useState<boolean>(false);
  const [lightingError, setLightingError] = useState<string | null>(null);
  const [travelSource, setTravelSource] = useState('');
  const [travelDestination, setTravelDestination] = useState('');
  const [travelStartDate, setTravelStartDate] = useState(new Date().toISOString().slice(0, 10));
  const [travelEndDate, setTravelEndDate] = useState(new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10));
  const [travelMode, setTravelMode] = useState<TravelMode>('car');
  const [travelRecommendation, setTravelRecommendation] = useState<TravelPredictionResponse | null>(null);
  const [isTravelLoading, setIsTravelLoading] = useState(false);
  const [travelError, setTravelError] = useState<string | null>(null);
  const travelAbortControllerRef = useRef<AbortController | null>(null);
  const [isUrbanPulseOpen, setIsUrbanPulseOpen] = useState(false);
  const [isUrbanPulseLocationPickMode, setIsUrbanPulseLocationPickMode] = useState(false);
  const [urbanPulseLocation, setUrbanPulseLocation] = useState<{ latitude: number; longitude: number; location_name?: string } | null>(null);
  const [urbanPulseReports, setUrbanPulseReports] = useState<UrbanPulseReport[]>([]);
  const [urbanPulseMapFocus, setUrbanPulseMapFocus] = useState<UrbanPulseReport | null>(null);
  const [isSavedLocationsOpen, setIsSavedLocationsOpen] = useState(false);
  const [isSavedLocationPickMode, setIsSavedLocationPickMode] = useState(false);
  const [savedLocationSelectedPoint, setSavedLocationSelectedPoint] = useState<SavedPoint | null>(null);
  const [savedLocationMapFocus, setSavedLocationMapFocus] = useState<SavedPoint | null>(null);
  const [savedLocationsUnreadCount, setSavedLocationsUnreadCount] = useState(0);
  const [isReportsOpen, setIsReportsOpen] = useState(false);
  const [isReportMapPickMode, setIsReportMapPickMode] = useState(false);
  const [reportMapPoint, setReportMapPoint] = useState<RegionalArea | null>(null);

  useEffect(() => {
    if (view === 'map' && activeModule === 'construction') return;

    setConstructionAOI(null);
    setConstructionResult(null);
    setConstructionError(null);
    setIsCheckingConstruction(false);
  }, [activeModule, view]);

  useEffect(() => {
    if (view !== 'regional') {
      setRegionalSelectionMode(null);
      setRegionalSelectionError(null);
    }
  }, [view]);

  useEffect(() => () => {
    constructionAbortControllerRef.current?.abort();
  }, [constructionAOI, activeModule, view]);

  useEffect(() => {
    const titles: Record<ViewState, string> = {
      landing: 'UrbanInsight | Urban Intelligence Platform',
      map: 'UrbanInsight | Dashboard',
      categories: 'UrbanInsight | Intelligence Modules',
      regional: 'UrbanInsight | Regional Intelligence',
      travel: 'UrbanInsight | Journey Intelligence',
    };
    const mapTitles: Record<string, string> = {
      traffic: 'UrbanInsight | Traffic Intelligence',
      pollution: 'UrbanInsight | Air Quality',
      construction: 'UrbanInsight | Construction Monitoring',
      reservoirs: 'UrbanInsight | Water Intelligence',
      lighting: 'UrbanInsight | Lighting Intelligence',
    };
    const moduleTitles: Record<ModuleState, string> = {
      urban: mapTitles[activeLayerId] || titles.map,
      construction: 'UrbanInsight | Construction Monitoring',
      reservoirs: 'UrbanInsight | Water Intelligence',
      lighting: 'UrbanInsight | Lighting Intelligence',
    };
    document.title = isUrbanPulseOpen
      ? 'UrbanInsight | UrbanPulse'
      : view === 'map'
        ? moduleTitles[activeModule]
        : titles[view];
  }, [activeLayerId, activeModule, isUrbanPulseOpen, view]);

  const urbanCacheRef = useRef<Record<string, {
    traffic: any;
    aqi: any;
    static: any;
    timestamp: number;
  }>>({});

  const navigateToView = (nextView: ViewState, nextModule = activeModule) => {
    const nextState: AppHistoryState = { view: nextView, activeModule: nextModule };
    window.history.pushState({ ...window.history.state, urbanInsight: nextState }, '', window.location.href);
    setView(nextView);
    setActiveModule(nextModule);
  };

  const openSavedLocations = () => {
    setIsSavedLocationsOpen(true);
  };

  const openReports = () => {
    setIsReportsOpen(true);
  };

  const swapTravelLocations = () => {
    setTravelSource(travelDestination);
    setTravelDestination(travelSource);
  };

  const focusUrbanPulseReport = (report: UrbanPulseReport) => {
    setUrbanPulseMapFocus(report);
    if (view !== 'map' || activeModule !== 'urban') navigateToView('map', 'urban');
  };

  const findBestTravelTime = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!travelSource.trim() || !travelDestination.trim() || !travelStartDate || !travelEndDate || travelStartDate > travelEndDate) return;

    setIsTravelLoading(true);
    setTravelError(null);
    setTravelRecommendation(null);
    travelAbortControllerRef.current?.abort();
    const controller = new AbortController();
    travelAbortControllerRef.current = controller;
    try {
      const result = await predictTravel(travelSource, travelDestination, travelStartDate, travelEndDate, travelMode, controller.signal);
      if (travelAbortControllerRef.current === controller) setTravelRecommendation(result);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setTravelError(error instanceof Error ? error.message : 'LIVE ROUTING DATA UNAVAILABLE');
      }
    } finally {
      if (travelAbortControllerRef.current === controller) {
        setIsTravelLoading(false);
      }
    }
  };

  useEffect(() => {
    const currentState: AppHistoryState = { view, activeModule };
    window.history.replaceState({ ...window.history.state, urbanInsight: currentState }, '', window.location.href);

    const handlePopState = (event: PopStateEvent) => {
      const nextState = event.state?.urbanInsight as AppHistoryState | undefined;
      if (!nextState) {
        setView('landing');
        setActiveModule('urban');
        return;
      }
      setView(nextState.view);
      setActiveModule(nextState.activeModule);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const handleMapClick = (lat: number, lng: number) => {
    if (isReportMapPickMode) {
      setReportMapPoint({
        id: createRegionalAreaId(),
        name: `Map point ${lat.toFixed(4)}, ${lng.toFixed(4)}`,
        latitude: lat,
        longitude: lng,
        selectionType: 'point',
      });
      setIsReportMapPickMode(false);
      openReports();
      return;
    }

    if (isSavedLocationPickMode) {
      setSavedLocationSelectedPoint({ latitude: lat, longitude: lng });
      setIsSavedLocationPickMode(false);
      openSavedLocations();
      return;
    }

    if (view === 'regional' && regionalSelectionMode === 'map') {
      if (regionalAreas.length >= MAX_REGIONAL_AREAS) {
        setRegionalSelectionError(`Compare up to ${MAX_REGIONAL_AREAS} areas at a time.`);
      } else {
        const area: RegionalArea = {
          id: createRegionalAreaId(),
          name: `Area ${regionalAreas.length + 1}`,
          latitude: lat,
          longitude: lng,
          selectionType: 'point',
        };
        const updatedAreas = appendRegionalArea(regionalAreas, area);
        if (updatedAreas.length === regionalAreas.length) {
          setRegionalSelectionError('That map point is already in the comparison.');
        } else {
          setRegionalAreas(updatedAreas);
          setRegionalSelectionError(null);
        }
      }
      setRegionalSelectionMode(null);
      return;
    }

    if (isUrbanPulseLocationPickMode) {
      setUrbanPulseLocation({
        latitude: lat,
        longitude: lng,
        location_name: `${lat.toFixed(6)}, ${lng.toFixed(6)}`,
      });
      setIsUrbanPulseLocationPickMode(false);
      setIsUrbanPulseOpen(true);
      return;
    }
    selectedLocationRequestKeyRef.current = selectionRequestKey(lat, lng);
    // 1. Find nearest point in active layer datasets
    const data = datasets[activeLayerId] || [];
    let nearest = data.length > 0 ? data[0] : null;
    let minDistance = Infinity;

    if (data.length > 0) {
      data.forEach(p => {
        const d = Math.sqrt(Math.pow(p.latitude - lat, 2) + Math.pow(p.longitude - lng, 2));
        if (d < minDistance) {
          minDistance = d;
          nearest = p;
        }
      });
    }

    const isNear = minDistance < 0.02;

    if (isNear && nearest) {
      // Near an existing data point: use its label directly
      setSelectedPoint(nearest);
      setClickedPoint({
        lat,
        lng,
        label: nearest.label || 'Unknown Area',
        value: nearest.value
      });
      setIsGeocoding(false);
      
      if (geocodeTimeoutRef.current) {
        clearTimeout(geocodeTimeoutRef.current);
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      return;
    }

    // 2. Not near any data point: check cache
    const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    if (geocodeCacheRef.current[cacheKey]) {
      setClickedPoint({
        lat,
        lng,
        label: geocodeCacheRef.current[cacheKey],
        value: 0
      });
      setIsGeocoding(false);
      
      if (geocodeTimeoutRef.current) {
        clearTimeout(geocodeTimeoutRef.current);
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      return;
    }

    // 3. Not in cache: show raw coords first + load address debounced
    const rawLabel = `Sector ${lat.toFixed(3)}, ${lng.toFixed(3)}`;
    setSelectedPoint(null);
    setClickedPoint({
      lat,
      lng,
      label: rawLabel,
      value: 0
    });
    setIsGeocoding(true);

    if (geocodeTimeoutRef.current) {
      clearTimeout(geocodeTimeoutRef.current);
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    geocodeTimeoutRef.current = setTimeout(async () => {
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const response = await fetch(
          `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
          {
            signal: controller.signal,
            headers: {
              'User-Agent': 'UrbanInsight-Geospatial-Intelligence-Platform/1.0',
              'Referer': window.location.origin
            }
          }
        );

        if (!response.ok) {
          throw new Error(`HTTP error ${response.status}`);
        }

        const resData = await response.json();
        
        // Build address parts: suburb/neighbourhood/sublocality + city/town/county
        let shortLabel = '';
        if (resData.address) {
          const addr = resData.address;
          const parts = [];
          
          if (addr.suburb) parts.push(addr.suburb);
          else if (addr.neighbourhood) parts.push(addr.neighbourhood);
          else if (addr.sublocality) parts.push(addr.sublocality);
          
          if (addr.city) parts.push(addr.city);
          else if (addr.town) parts.push(addr.town);
          else if (addr.county) parts.push(addr.county);
          
          shortLabel = parts.join(', ');
        }

        const finalLabel = shortLabel || resData.display_name || rawLabel;

        geocodeCacheRef.current[cacheKey] = finalLabel;

        setClickedPoint(prev => {
          if (prev && prev.lat === lat && prev.lng === lng) {
            return { ...prev, label: finalLabel };
          }
          return prev;
        });
      } catch (err: any) {
        if (err.name !== 'AbortError') {
          console.error("Reverse Geocoding failed:", err);
        }
      } finally {
        if (abortControllerRef.current === controller) {
          setIsGeocoding(false);
        }
      }
    }, 500);
  };

  const handleSearchedLocation = (location: GeocodingResult) => {
    selectedLocationRequestKeyRef.current = selectionRequestKey(location.latitude, location.longitude);
    setSearchedLocation(location);
    setSearchQuery(location.displayName);
    setSearchSuggestions([]);
    setSelectedSuggestionIndex(-1);
    setSearchError(null);
    setSelectedPoint(null);
    setIsGeocoding(false);

    if (geocodeTimeoutRef.current) {
      clearTimeout(geocodeTimeoutRef.current);
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    setClickedPoint({
      lat: location.latitude,
      lng: location.longitude,
      label: location.displayName,
      value: 0,
    });
  };

  const addRegionalPolygon = (
    polygon: GeoJSON.Polygon,
    centroid: { latitude: number; longitude: number },
  ) => {
    if (regionalAreas.length >= MAX_REGIONAL_AREAS) {
      setRegionalSelectionError(`Compare up to ${MAX_REGIONAL_AREAS} areas at a time.`);
      setRegionalSelectionMode(null);
      return;
    }
    const area: RegionalArea = {
      id: createRegionalAreaId(),
      name: `Area ${regionalAreas.length + 1}`,
      latitude: centroid.latitude,
      longitude: centroid.longitude,
      selectionType: 'polygon',
      boundary: polygon,
    };
    const updatedAreas = appendRegionalArea(regionalAreas, area);
    if (updatedAreas.length === regionalAreas.length) {
      setRegionalSelectionError('An area with this centroid is already in the comparison.');
    } else {
      setRegionalAreas(updatedAreas);
      setRegionalSelectionError(null);
    }
    setRegionalSelectionMode(null);
  };

  const executeLocationSearch = async (query = searchQuery) => {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) return;

    if (selectedSuggestionIndex >= 0 && searchSuggestions[selectedSuggestionIndex]) {
      handleSearchedLocation(searchSuggestions[selectedSuggestionIndex]);
      return;
    }

    searchAbortControllerRef.current?.abort();
    const controller = new AbortController();
    searchAbortControllerRef.current = controller;
    setIsSearchLoading(true);
    setSearchError(null);

    try {
      const results = await geocodeLocation(trimmedQuery, controller.signal, 5);
      if (results.length === 0) {
        setSearchError('Location not found');
        setSearchSuggestions([]);
        return;
      }
      handleSearchedLocation(results[0]);
    } catch (error: any) {
      if (error.name !== 'AbortError') {
        setSearchError('Unable to search locations');
      }
    } finally {
      if (searchAbortControllerRef.current === controller) {
        setIsSearchLoading(false);
      }
    }
  };

  useEffect(() => {
    const trimmedQuery = searchQuery.trim();
    if (trimmedQuery.length < 2 || searchedLocation?.displayName === searchQuery) {
      setSearchSuggestions([]);
      setSelectedSuggestionIndex(-1);
      return;
    }

    searchAbortControllerRef.current?.abort();
    const controller = new AbortController();
    searchAbortControllerRef.current = controller;
    const timeout = window.setTimeout(async () => {
      setIsSearchLoading(true);
      setSearchError(null);
      try {
        const results = await geocodeLocation(trimmedQuery, controller.signal, 5);
        setSearchSuggestions(results);
        setSelectedSuggestionIndex(results.length > 0 ? 0 : -1);
      } catch (error: any) {
        if (error.name !== 'AbortError') {
          setSearchSuggestions([]);
          setSearchError('Unable to search locations');
        }
      } finally {
        if (searchAbortControllerRef.current === controller) {
          setIsSearchLoading(false);
        }
      }
    }, 350);

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [searchQuery, searchedLocation]);

  // Trigger parallel API/database queries when clickedPoint changes
  useEffect(() => {
    if (!clickedPoint) {
      setTrafficData(null);
      setAqiData(null);
      setStaticLayersData(null);
      setIsTrafficLoading(false);
      setIsAqiLoading(false);
      setIsStaticLoading(false);
      setTrafficError(null);
      setAqiError(null);
      setStaticError(null);
      return;
    }

    let isCurrentRequest = true;
    const controller = new AbortController();
    const { lat, lng } = clickedPoint;
    const cacheKey = selectionRequestKey(lat, lng);
    if (selectedLocationRequestKeyRef.current !== cacheKey) {
      return () => controller.abort();
    }
    const now = Date.now();
    const cached = urbanCacheRef.current[cacheKey];

    // Caching for 60 seconds (60000ms)
    if (cached && now - cached.timestamp < 60000) {
      setTrafficData(cached.traffic);
      setAqiData(cached.aqi);
      setStaticLayersData(cached.static);
      setTrafficError(null);
      setAqiError(null);
      setStaticError(null);
      setIsTrafficLoading(false);
      setIsAqiLoading(false);
      setIsStaticLoading(false);
      return () => {
        isCurrentRequest = false;
        controller.abort();
      };
    }

    setTrafficData(null);
    setAqiData(null);
    setStaticLayersData(null);
    setIsTrafficLoading(true);
    setIsAqiLoading(true);
    setIsStaticLoading(true);
    setTrafficError(null);
    setAqiError(null);
    setStaticError(null);
    
    let trafficRes: any = null;
    let aqiRes: any = null;
    let staticRes: any = null;

    const maybeCache = () => {
      if (
        trafficRes && trafficRes.status !== 'error'
        && aqiRes && aqiRes.status !== 'error'
        && staticRes && staticRes.status !== 'error'
      ) {
        urbanCacheRef.current[cacheKey] = {
          traffic: trafficRes,
          aqi: aqiRes,
          static: staticRes,
          timestamp: Date.now()
        };
      }
    };

    // 1. Fetch live TomTom Traffic data
    const getTraffic = async () => {
      try {
        const res = await fetchTrafficFlowTomTom(lat, lng, controller.signal);
        if (!isCurrentRequest || !isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)) return;
        trafficRes = res;
        if (isCurrentRequest) setTrafficData(res);
        if (res.status === 'error') {
          if (isCurrentRequest) setTrafficError(res.message || 'Error fetching traffic');
        }
        maybeCache();
      } catch (err: any) {
        if (
          isCurrentRequest
          && isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)
          && err.name !== 'AbortError'
        ) {
          setTrafficError(err.message || 'Error fetching traffic');
        }
      } finally {
        if (isCurrentRequest && isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)) {
          setIsTrafficLoading(false);
        }
      }
    };

    // 2. Fetch live WAQI Air Quality data
    const getAqi = async () => {
      try {
        const res = await fetchAQI(lat, lng, controller.signal);
        if (!isCurrentRequest || !isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)) return;
        aqiRes = res;
        if (isCurrentRequest) setAqiData(res);
        if (res.status === 'error') {
          if (isCurrentRequest) setAqiError(res.message || 'Error fetching AQI');
        }
        maybeCache();
      } catch (err: any) {
        if (
          isCurrentRequest
          && isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)
          && err.name !== 'AbortError'
        ) {
          setAqiError(err.message || 'Error fetching AQI');
        }
      } finally {
        if (isCurrentRequest && isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)) {
          setIsAqiLoading(false);
        }
      }
    };

    // 3. Fetch static Population & Crime database records
    const getStatic = async () => {
      try {
        const res = await fetchStaticLayers(lat, lng, controller.signal);
        if (!isCurrentRequest || !isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)) return;
        staticRes = res;
        if (isCurrentRequest) setStaticLayersData(res);
        if (res.status === 'error') {
          if (isCurrentRequest) setStaticError(res.message || 'Error fetching static layers');
        }
        maybeCache();
      } catch (err: any) {
        if (
          isCurrentRequest
          && isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)
          && err.name !== 'AbortError'
        ) {
          setStaticError(err.message || 'Error fetching static layers');
        }
      } finally {
        if (isCurrentRequest && isLatestSelectionRequest(cacheKey, selectedLocationRequestKeyRef.current, controller.signal)) {
          setIsStaticLoading(false);
        }
      }
    };

    getTraffic();
    getAqi();
    getStatic();
    return () => {
      isCurrentRequest = false;
      controller.abort();
    };
  }, [clickedPoint?.lat, clickedPoint?.lng]);

  useEffect(() => {
    if (activeModule !== 'lighting' || !clickedPoint) {
      setIsLightingLoading(false);
      setLightingResult(null);
      setLightingError(null);
      return;
    }

    let isCurrentRequest = true;
    const controller = new AbortController();
    const { lat, lng } = clickedPoint;
    const requestKey = selectionRequestKey(lat, lng);
    if (selectedLocationRequestKeyRef.current !== requestKey) {
      return () => controller.abort();
    }
    setIsLightingLoading(true);
    setLightingResult(null);
    setLightingError(null);

    const loadLighting = async () => {
      try {
        const result = await checkLightingAdequacy(lat, lng, controller.signal);
        if (isCurrentRequest && isLatestSelectionRequest(requestKey, selectedLocationRequestKeyRef.current, controller.signal)) {
          setLightingResult(result);
        }
      } catch (error) {
        if (
          isCurrentRequest
          && isLatestSelectionRequest(requestKey, selectedLocationRequestKeyRef.current, controller.signal)
          && !(error instanceof Error && error.name === 'AbortError')
        ) {
          setLightingError(error instanceof Error ? error.message : 'Error checking lighting');
        }
      } finally {
        if (isCurrentRequest && isLatestSelectionRequest(requestKey, selectedLocationRequestKeyRef.current, controller.signal)) {
          setIsLightingLoading(false);
        }
      }
    };

    void loadLighting();
    return () => {
      isCurrentRequest = false;
      controller.abort();
    };
  }, [activeModule, clickedPoint?.lat, clickedPoint?.lng]);

  // Reactively sync clickedPoint.value to the active layer's metrics
  useEffect(() => {
    if (!clickedPoint) return;

    let resolvedValue = 0;
    if (activeLayerId === 'traffic' && trafficData && trafficData.status === 'ok') {
      resolvedValue = trafficData.congestion_percentage;
    } else if (activeLayerId === 'pollution' && aqiData && aqiData.status === 'ok') {
      resolvedValue = aqiData.aqi;
    } else if (activeLayerId === 'population' && staticLayersData && staticLayersData.status === 'ok') {
      resolvedValue = staticLayersData.population_density_2020;
    } else if (activeLayerId === 'crime' && staticLayersData && staticLayersData.status === 'ok') {
      resolvedValue = staticLayersData.annual_crime_rate_2025;
    }

    setClickedPoint(prev => {
      if (prev && prev.value !== resolvedValue) {
        return { ...prev, value: resolvedValue };
      }
      return prev;
    });
  }, [activeLayerId, trafficData, aqiData, staticLayersData]);


  // Register global test hook for end-to-end testing
  useEffect(() => {
    (window as any).triggerMapClick = handleMapClick;
    return () => {
      delete (window as any).triggerMapClick;
    };
  }, [handleMapClick]);

  // Clean up pending requests/timers on unmount
  useEffect(() => {
    return () => {
      if (geocodeTimeoutRef.current) {
        clearTimeout(geocodeTimeoutRef.current);
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);




  // Fetch reservoir data when reservoirs module is active
  useEffect(() => {
    if (activeModule !== 'reservoirs') return;
    
    const loadReservoirData = async () => {
      setReservoirError(null);
      try {
        const sum = await fetchReservoirCurrent();
        setReservoirSummary(sum);
        
        const ovs = await fetchOverflowEvents();
        setReservoirOverflows(ovs);
      } catch (err) {
        console.error("Error loading current reservoirs:", err);
        setReservoirError(err instanceof Error ? err.message : "Live reservoir data unavailable.");
      }
    };
    
    loadReservoirData();
    const refreshTimer = window.setInterval(loadReservoirData, 30 * 60 * 1000);
    return () => window.clearInterval(refreshTimer);
  }, [activeModule]);

  // Fetch history when selected lake changes or history lookback days changes
  useEffect(() => {
    if (activeModule !== 'reservoirs') return;
    
    const loadHistory = async () => {
      setIsLoadingReservoirHistory(true);
      try {
        const hist = await fetchReservoirHistory(selectedLakeName || undefined, reservoirHistoryDays);
        setReservoirHistory(hist);
      } catch (err) {
        console.error("Error loading reservoir history:", err);
      } finally {
        setIsLoadingReservoirHistory(false);
      }
    };
    
    loadHistory();
  }, [selectedLakeName, reservoirHistoryDays, activeModule]);

  const handleTriggerReservoirScrape = async () => {
    setIsScrapingReservoir(true);
    setScrapeReservoirError(null);
    setScrapeReservoirSuccess(false);
    try {
      const refreshResult = await triggerManualScrape();
      // Reload summary
      const sum = await fetchReservoirCurrent();
      setReservoirSummary(sum);
      setReservoirError(null);
      if (refreshResult.status === 'cached') {
        setScrapeReservoirError(refreshResult.message);
      } else {
        setScrapeReservoirSuccess(true);
        setTimeout(() => setScrapeReservoirSuccess(false), 4000);
      }
    } catch (err: any) {
      setScrapeReservoirError(err.message || "Failed to trigger scrape.");
      setReservoirError(err.message || "Failed to refresh live reservoir data.");
    } finally {
      setIsScrapingReservoir(false);
    }
  };


  const activeLayer = useMemo(() => 
    URBAN_LAYERS.find(l => l.id === activeLayerId) || URBAN_LAYERS[0]
  , [activeLayerId]);

  // Check for critical alerts
  useEffect(() => {
    const data = datasets[activeLayerId] || [];
    const alerts = data
      .filter(p => p.value >= (activeLayer?.criticalThreshold || 80))
      .slice(0, 3)
      .map(p => ({
        layer: activeLayer?.name || 'Unknown',
        location: p.label || 'Unknown',
        value: p.value,
        unit: activeLayer?.unit || 'Units'
      }));
    setCriticalAlerts(alerts);
  }, [datasets, activeLayerId, activeLayer]);

  // Generate AI Insight when layer changes
  useEffect(() => {
    const generateInsight = async () => {
      if (!activeLayer) return;
      setIsLoadingInsight(true);
      const data = datasets[activeLayerId] || [];
      const topSpots = [...data]
        .sort((a, b) => b.value - a.value)
        .slice(0, 5)
        .map(p => ({ label: p.label || 'Unknown', value: p.value }));
      
      // Use demo insight if no API key (for presentation)
      const demoInsights: Record<string, string> = {
        traffic: 'Traffic congestion peaks at Andheri Station and BKC during 8-10 AM. Implementing dedicated bus lanes on Andheri-BKC corridor could reduce congestion by 30% during peak hours.',
        pollution: 'Critical air quality in industrial zones (Andheri, Kurla) driven by vehicle emissions and factory operations. Recommend implementing emission controls and expanding green buffers around these areas.',
        population: 'High density clusters in Bandra, Dadar, and Sion indicate residential congestion. Strategic vertical development and improved transit infrastructure needed in these zones.',
        crime: 'Crime hotspots concentrate in Mankhurd and Govandi areas. Enhanced surveillance and community policing in these sectors could reduce incident rates by 25%.'
      };
      
      setAiInsight(demoInsights[activeLayerId] || 'Analyzing urban patterns...');
      setIsLoadingInsight(false);
    };
    
    generateInsight();
  }, [activeLayerId, activeLayer, datasets]);

  const filteredData = useMemo(() => {
    const data = datasets[activeLayerId] || [];
    return data.filter(p => p.value >= threshold);
  }, [datasets, activeLayerId, threshold]);

  const heatmapPoints = useMemo(() => {
    const maxVal = Math.max(...filteredData.map(p => p.value), 1);
    return filteredData.map(p => [p.latitude, p.longitude, p.value / maxVal] as [number, number, number]);
  }, [filteredData]);

  const isInspectorOpen = activeModule === 'reservoirs'
    ? true
    : activeModule === 'construction'
      ? Boolean(clickedPoint || constructionResult)
      : Boolean(clickedPoint);

  const handleFileUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    Papa.parse(file, {
      header: true,
      dynamicTyping: true,
      complete: (results) => {
        const parsedData = results.data
          .filter((row: any) => row.latitude && row.longitude && row.value !== undefined)
          .map((row: any) => ({
            latitude: Number(row.latitude),
            longitude: Number(row.longitude),
            value: Number(row.value),
            label: row.label || row.Area || 'Unknown Location',
            timestamp: row.timestamp,
            category: row.category
          }));

        if (parsedData.length > 0) {
          setDatasets(prev => ({
            ...prev,
            [activeLayerId]: parsedData
          }));
          
          // Show success message and switch to map view
          setUploadedRowCount(parsedData.length);
          setShowUploadSuccess(true);
          
          // Auto-switch to map view to show heatmap
          setTimeout(() => {
            navigateToView('map');
            // Auto-hide success message after 4 seconds
            setTimeout(() => setShowUploadSuccess(false), 4000);
          }, 300);
        }
      }
    });
    
    // Reset file input
    event.target.value = '';
  };

  const handleCheckConstruction = async () => {
    if (!constructionAOI) return;
    constructionAbortControllerRef.current?.abort();
    const controller = new AbortController();
    constructionAbortControllerRef.current = controller;
    setIsCheckingConstruction(true);
    setConstructionError(null);
    try {
      const result = await checkConstructionActivity(constructionAOI, {
        dateRange: {
          lookback_days: lookbackDays,
          baseline_offset_days: baselineOffsetDays,
          max_cloud_cover: maxCloudCover,
        },
      }, controller.signal);
      if (constructionAbortControllerRef.current !== controller) return;
      setConstructionResult(result);
      if (result.status === 'no_scenes_found') {
        setConstructionError(null); // shown inline in the results panel, not as a form error
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const message = err instanceof ConstructionApiError ? err.message : 'Unexpected error checking construction activity.';
      setConstructionError(message);
      setConstructionResult(null);
    } finally {
      if (constructionAbortControllerRef.current === controller) setIsCheckingConstruction(false);
    }
  };

  const handleClearConstructionAOI = () => {
    setConstructionAOI(null);
    setConstructionResult(null);
    setConstructionError(null);
  };

  const getIntensityColor = (value: number, max: number) => {
    const ratio = value / max;
    if (ratio > 0.75) return 'bg-red-600/90 border-red-400/50 text-white shadow-[0_0_40px_rgba(220,38,38,0.4)]';
    if (ratio > 0.45) return 'bg-amber-500/90 border-amber-300/50 text-black shadow-[0_0_30px_rgba(245,158,11,0.2)]';
    return 'bg-emerald-600/90 border-emerald-400/50 text-white shadow-[0_0_30px_rgba(16,185,129,0.3)]';
  };

  const renderLanding = () => (
    <div className="flex flex-col w-full relative z-10">
      {/* Hero Section */}
      <section className="min-h-screen flex flex-col items-center justify-center space-y-12 px-8 relative overflow-hidden">
        <motion.div 
          initial={{ y: -50, opacity: 0 }}
          whileInView={{ y: 0, opacity: 1 }}
          viewport={{ once: true }}
          transition={{ duration: 1, ease: "easeOut" }}
          className="text-center space-y-6"
        >
          <div className="flex flex-col items-center justify-center space-y-4 mb-8">
            <div className="relative">
              <motion.div 
                animate={{ scale: [1, 1.2, 1], opacity: [0.2, 0.5, 0.2] }}
                transition={{ duration: 4, repeat: Infinity }}
                className="absolute inset-0 bg-emerald-500/20 blur-3xl rounded-full"
              />
              <Globe className="w-24 h-24 text-emerald-400 relative z-10" />
            </div>
            <div className="space-y-1">
              <h1 className="text-8xl font-black tracking-tighter italic leading-none">
                URBAN<span className="text-emerald-400">INSIGHT</span>
              </h1>
              <div className="flex items-center justify-center space-x-3">
                <div className="h-px w-12 bg-white/20" />
                <p className="text-xs font-black text-white/40 uppercase tracking-[0.6em]">Command & Control v2.4.0</p>
                <div className="h-px w-12 bg-white/20" />
              </div>
              <div className="pt-3 flex justify-center">
                <span className="glass inline-flex items-center gap-2 rounded-full border border-white/10 px-4 py-1.5 text-[10px] font-mono tracking-wider text-emerald-300/90">
                  <span className={cn("h-2 w-2 rounded-full", anonymousSession ? "bg-emerald-400" : sessionError ? "bg-rose-400" : "bg-amber-400 animate-pulse")} />
                  {anonymousSession
                    ? `Anonymous ID: ${anonymousSession.display_id}`
                    : sessionLoading
                      ? 'Assigning Anonymous ID…'
                      : 'Anonymous ID unavailable'}
                </span>
              </div>
            </div>
          </div>
        </motion.div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-10 w-full max-w-6xl">
          <motion.button
            whileHover={{ scale: 1.02, y: -10 }}
            whileTap={{ scale: 0.98 }}
            onClick={() => navigateToView('map')}
            className="glass group p-16 rounded-[4rem] border-white/5 hover:border-emerald-500/30 transition-all text-left space-y-8 relative overflow-hidden"
          >
            <div className="absolute top-0 right-0 p-8 opacity-5 group-hover:opacity-10 transition-opacity">
              <Maximize2 className="w-48 h-48" />
            </div>
            <div className="w-20 h-20 bg-emerald-500/20 rounded-3xl flex items-center justify-center group-hover:bg-emerald-500 group-hover:text-black transition-all duration-500 shadow-2xl">
              <Maximize2 className="w-10 h-10" />
            </div>
            <div className="space-y-3">
              <h2 className="text-4xl font-black uppercase italic tracking-tight">Geospatial <span className="text-emerald-400">Map</span></h2>
              <p className="text-white/40 text-sm font-medium leading-relaxed max-w-xs">Immersive real-time command center with multi-layer geospatial visualization and node analysis.</p>
            </div>
            <div className="flex items-center text-emerald-400 text-[10px] font-black uppercase tracking-[0.3em]">
              Initialize Interface <ChevronRight className="w-4 h-4 ml-2 animate-bounce-x" />
            </div>
          </motion.button>

          <motion.button
            whileHover={{ scale: 1.02, y: -10 }}
            whileTap={{ scale: 0.98 }}
            onClick={() => navigateToView('categories')}
            className="glass group p-16 rounded-[4rem] border-white/5 hover:border-blue-500/30 transition-all text-left space-y-8 relative overflow-hidden"
          >
            <div className="absolute top-0 right-0 p-8 opacity-5 group-hover:opacity-10 transition-opacity">
              <Cpu className="w-48 h-48" />
            </div>
            <div className="w-20 h-20 bg-blue-500/20 rounded-3xl flex items-center justify-center group-hover:bg-blue-500 group-hover:text-black transition-all duration-500 shadow-2xl">
              <Cpu className="w-10 h-10" />
            </div>
            <div className="space-y-3">
              <h2 className="text-4xl font-black uppercase italic tracking-tight">Regional <span className="text-blue-400">Matrix</span></h2>
              <p className="text-white/40 text-sm font-medium leading-relaxed max-w-xs">Dynamic activity distribution matrix with comparative regional analysis and intensity mapping.</p>
            </div>
            <div className="flex items-center text-blue-400 text-[10px] font-black uppercase tracking-[0.3em]">
              Access Intelligence <ChevronRight className="w-4 h-4 ml-2 animate-bounce-x" />
            </div>
          </motion.button>
        </div>

        {/* Hero Bottom Metrics */}
        

        <motion.div 
          animate={{ y: [0, 10, 0] }}
          transition={{ duration: 2, repeat: Infinity }}
          className="absolute bottom-10 left-1/2 -translate-x-1/2 flex flex-col items-center space-y-2 opacity-40"
        >
          <span className="text-[8px] font-black uppercase tracking-[0.4em]">Scroll to Explore</span>
          <div className="w-px h-12 bg-gradient-to-b from-emerald-400 to-transparent" />
        </motion.div>
      </section>

      {/* Platform Overview Section */}
      <section className="py-32 px-8 max-w-7xl mx-auto w-full grid grid-cols-1 lg:grid-cols-2 gap-24 items-center">
        <motion.div 
          initial={{ opacity: 0, x: -50 }}
          whileInView={{ opacity: 1, x: 0 }}
          viewport={{ once: true }}
          className="space-y-8"
        >
          <div className="space-y-4">
            <span className="text-xs font-black text-emerald-400 uppercase tracking-[0.4em]">Integrated Intelligence</span>
            <h2 className="text-6xl font-black italic uppercase tracking-tighter leading-none">Unified Urban <br/> <span className="text-emerald-400">Command Center</span></h2>
          </div>
          <p className="text-white/40 text-lg leading-relaxed">
            UrbanInsight is more than just a dashboard. It's a comprehensive operating system for the modern city. By synthesizing data from IoT sensors, public records, and satellite imagery, we provide city planners and emergency responders with the clarity needed to make life-saving decisions in real-time.
          </p>
          <div className="grid grid-cols-2 gap-6">
            <div className="glass p-6 rounded-3xl border-white/5 space-y-2">
              <div className="text-emerald-400 font-black italic tracking-tighter text-2xl">99.9%</div>
              <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">Uptime Reliability</p>
            </div>
            <div className="glass p-6 rounded-3xl border-white/5 space-y-2">
              <div className="text-emerald-400 font-black italic tracking-tighter text-2xl">24/7</div>
              <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">Active Monitoring</p>
            </div>
          </div>
        </motion.div>

        <motion.div 
          initial={{ opacity: 0, scale: 0.8 }}
          whileInView={{ opacity: 1, scale: 1 }}
          viewport={{ once: true }}
          className="relative aspect-square"
        >
          <div className="absolute inset-0 bg-emerald-500/20 blur-[100px] rounded-full animate-pulse" />
          <div className="relative z-10 w-full h-full glass rounded-[4rem] border-white/10 flex items-center justify-center overflow-hidden">
            <div className="absolute inset-0 bg-grid-white/[0.05] bg-[size:30px_30px]" />
            <div className="relative flex flex-col items-center space-y-6">
              <div className="w-32 h-32 bg-emerald-500/20 rounded-full flex items-center justify-center border border-emerald-500/30">
                <Globe className="w-16 h-16 text-emerald-400 animate-spin-slow" />
              </div>
              <div className="text-center space-y-2">
                <div className="text-2xl font-black italic uppercase tracking-tighter">Global Mesh Network</div>
                <div className="flex items-center justify-center space-x-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
                  <span className="text-[10px] font-bold uppercase tracking-widest text-white/40">Syncing Local Nodes...</span>
                </div>
              </div>
            </div>
          </div>
        </motion.div>
      </section>

      {/* Features Section */}
      <section className="py-32 pb-40 px-8 max-w-7xl mx-auto w-full space-y-24">
        <div className="text-center space-y-4">
          <h2 className="text-6xl font-black italic uppercase tracking-tighter">Advanced <span className="text-emerald-400">Capabilities</span></h2>
          <p className="text-sm font-bold text-white/40 uppercase tracking-[0.4em]">Next-generation urban data processing</p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
          {[
            { icon: Zap, title: "Real-time Sync", desc: "Sub-millisecond latency in data propagation across all nodes and visualization layers." },
            { icon: ShieldAlert, title: "Anomaly Detection", desc: "AI-driven pattern recognition for identifying critical urban incidents before they escalate." },
            { icon: Database, title: "Massive Storage", desc: "Scalable infrastructure capable of processing petabytes of historical urban activity data." },
            { icon: Globe, title: "Global Mesh", desc: "Interconnected urban networks providing a unified view of global metropolitan trends." },
            { icon: Terminal, title: "Custom Queries", desc: "Powerful command-line interface for complex data extraction and regional filtering." },
            { icon: Settings, title: "Dynamic Config", desc: "Fully customizable visualization parameters to suit specific operational requirements." }
          ].map((feature, i) => (
            <motion.div
              key={i}
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ delay: i * 0.1 }}
              className="glass p-10 rounded-[2.5rem] border-white/5 space-y-6 hover:border-emerald-500/20 transition-all group"
            >
              <div className="w-16 h-16 bg-white/5 rounded-2xl flex items-center justify-center group-hover:bg-emerald-500/20 group-hover:text-emerald-400 transition-all">
                <feature.icon className="w-8 h-8" />
              </div>
              <div className="space-y-2">
                <h3 className="text-xl font-bold uppercase tracking-tight italic">{feature.title}</h3>
                <p className="text-white/40 text-sm leading-relaxed">{feature.desc}</p>
              </div>
            </motion.div>
          ))}
        </div>
      </section>
    </div>
  );

  const renderCategories = () => (
    <div className="flex min-h-full flex-col items-center justify-start space-y-12 relative z-10 px-8 py-12 pb-28 max-w-7xl mx-auto">
      <motion.div 
        initial={{ y: -20, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        className="text-center space-y-4"
      >
        <div className="flex items-center justify-center space-x-4 mb-2">
          <button onClick={() => navigateToView('landing')} aria-label="Back to dashboard" className="glass p-3 rounded-2xl hover:bg-white/10 transition-all absolute left-8 top-12">
            <ChevronLeft className="w-6 h-6" />
          </button>
          <h2 className="text-5xl font-black italic uppercase tracking-tighter">Analysis <span className="text-emerald-400">Domains</span></h2>
        </div>
        <p className="text-sm font-bold text-white/40 uppercase tracking-[0.4em]">Choose a focus area for your source-labelled regional comparison</p>
      </motion.div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-8 w-full">
        {URBAN_LAYERS.map((layer, i) => (
          <motion.button
            key={layer.id}
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: i * 0.1 }}
            whileHover={{ y: -15, scale: 1.02 }}
            onClick={() => {
              setActiveLayerId(layer.id);
              navigateToView('regional');
            }}
            className="glass group p-10 rounded-[3rem] border-white/5 hover:border-white/20 transition-all text-center space-y-8 relative overflow-hidden"
          >
            <div className="absolute inset-0 bg-gradient-to-b from-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
            
            <div className={cn(
              "w-24 h-24 mx-auto rounded-[2rem] flex items-center justify-center transition-all duration-500 shadow-2xl",
              layer.id === 'traffic' && "bg-blue-500/20 text-blue-400 group-hover:bg-blue-500 group-hover:text-black group-hover:shadow-[0_0_30px_rgba(59,130,246,0.5)]",
              layer.id === 'pollution' && "bg-emerald-500/20 text-emerald-400 group-hover:bg-emerald-500 group-hover:text-black group-hover:shadow-[0_0_30px_rgba(16,185,129,0.5)]",
              layer.id === 'population' && "bg-purple-500/20 text-purple-400 group-hover:bg-purple-500 group-hover:text-black group-hover:shadow-[0_0_30px_rgba(139,92,246,0.5)]",
              layer.id === 'crime' && "bg-rose-500/20 text-rose-400 group-hover:bg-rose-500 group-hover:text-black group-hover:shadow-[0_0_30px_rgba(244,63,94,0.5)]"
            )}>
              {layer.id === 'traffic' && <Activity className="w-12 h-12" />}
              {layer.id === 'pollution' && <Wind className="w-12 h-12" />}
              {layer.id === 'population' && <Users className="w-12 h-12" />}
              {layer.id === 'crime' && <ShieldAlert className="w-12 h-12" />}
            </div>
            
            <div className="relative z-10">
              <h3 className="text-2xl font-black uppercase tracking-tight italic">{layer.name}</h3>
              <p className="text-[10px] text-white/40 mt-3 font-bold uppercase tracking-widest leading-relaxed">{layer.description}</p>
            </div>

            <div className="pt-4 flex justify-center">
              <div className="w-8 h-1 bg-white/10 rounded-full group-hover:w-16 group-hover:bg-white/40 transition-all duration-500" />
            </div>
          </motion.button>
        ))}

        <motion.button
          key="construction"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: URBAN_LAYERS.length * 0.1 }}
          whileHover={{ y: -15, scale: 1.02 }}
          onClick={() => {
            navigateToView('map', 'construction');
          }}
          className="glass group p-10 rounded-[3rem] border-white/5 hover:border-white/20 transition-all text-center space-y-8 relative overflow-hidden"
        >
          <div className="absolute inset-0 bg-gradient-to-b from-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />

          <div className="w-24 h-24 mx-auto rounded-[2rem] flex items-center justify-center transition-all duration-500 shadow-2xl bg-orange-500/20 text-orange-400 group-hover:bg-orange-500 group-hover:text-black group-hover:shadow-[0_0_30px_rgba(249,115,22,0.5)]">
            <HardHat className="w-12 h-12" />
          </div>

          <div className="relative z-10">
            <h3 className="text-2xl font-black uppercase tracking-tight italic">Construction Monitoring</h3>
            <p className="text-[10px] text-white/40 mt-3 font-bold uppercase tracking-widest leading-relaxed">
              Detect new built-up land via satellite change detection
            </p>
          </div>

          <div className="pt-4 flex justify-center">
            <div className="w-8 h-1 bg-white/10 rounded-full group-hover:w-16 group-hover:bg-white/40 transition-all duration-500" />
          </div>
        </motion.button>

        <motion.button
          key="lighting"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: (URBAN_LAYERS.length + 1) * 0.1 }}
          whileHover={{ y: -15, scale: 1.02 }}
          onClick={() => {
            navigateToView('map', 'lighting');
          }}
          className="glass group p-10 rounded-[3rem] border-white/5 hover:border-white/20 transition-all text-center space-y-8 relative overflow-hidden"
        >
          <div className="absolute inset-0 bg-gradient-to-b from-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />

          <div className="w-24 h-24 mx-auto rounded-[2rem] flex items-center justify-center transition-all duration-500 shadow-2xl bg-indigo-500/20 text-indigo-400 group-hover:bg-indigo-500 group-hover:text-black group-hover:shadow-[0_0_30px_rgba(99,102,241,0.5)]">
            <Moon className="w-12 h-12" />
          </div>

          <div className="relative z-10">
            <h3 className="text-2xl font-black uppercase tracking-tight italic">Nighttime Lighting</h3>
            <p className="text-[10px] text-white/40 mt-3 font-bold uppercase tracking-widest leading-relaxed">
              Assess lighting adequacy based on NASA Black Marble
            </p>
          </div>

          <div className="pt-4 flex justify-center">
            <div className="w-8 h-1 bg-white/10 rounded-full group-hover:w-16 group-hover:bg-white/40 transition-all duration-500" />
          </div>
        </motion.button>

        <motion.button
          key="travel"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: (URBAN_LAYERS.length + 2) * 0.1 }}
          whileHover={{ y: -15, scale: 1.02 }}
          onClick={() => navigateToView('travel')}
          className="glass group p-10 rounded-[3rem] border-white/5 hover:border-white/20 transition-all text-center space-y-8 relative overflow-hidden"
        >
          <div className="absolute inset-0 bg-gradient-to-b from-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
          <div className="w-24 h-24 mx-auto rounded-[2rem] flex items-center justify-center transition-all duration-500 shadow-2xl bg-emerald-500/20 text-emerald-400 group-hover:bg-emerald-500 group-hover:text-black group-hover:shadow-[0_0_30px_rgba(16,185,129,0.5)]">
            <CalendarDays className="w-12 h-12" />
          </div>
          <div className="relative z-10">
            <h3 className="text-2xl font-black uppercase tracking-tight italic">Travel Planner</h3>
            <p className="text-[10px] text-white/40 mt-3 font-bold uppercase tracking-widest leading-relaxed">
              Find the best time for your journey
            </p>
          </div>
          <div className="pt-4 flex justify-center">
            <div className="w-8 h-1 bg-white/10 rounded-full group-hover:w-16 group-hover:bg-white/40 transition-all duration-500" />
          </div>
        </motion.button>

        <motion.button
          key="urbanpulse"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: (URBAN_LAYERS.length + 3) * 0.1 }}
          whileHover={{ y: -15, scale: 1.02 }}
          onClick={() => setIsUrbanPulseOpen(true)}
          className="glass group p-10 rounded-[3rem] border-emerald-400/20 hover:border-emerald-400/50 transition-all text-center space-y-8 relative overflow-hidden"
        >
          <div className="absolute inset-0 bg-gradient-to-b from-emerald-500/10 to-transparent opacity-70 group-hover:opacity-100 transition-opacity" />
          <div className="relative z-10 w-24 h-24 mx-auto rounded-[2rem] flex items-center justify-center transition-all duration-500 shadow-2xl bg-emerald-500/20 text-emerald-400 group-hover:bg-emerald-500 group-hover:text-black group-hover:shadow-[0_0_30px_rgba(16,185,129,0.5)]">
            <MessageCircle className="w-12 h-12" />
          </div>
          <div className="relative z-10">
            <div className="flex items-center justify-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              <h3 className="text-2xl font-black uppercase tracking-tight italic">UrbanPulse</h3>
            </div>
            <p className="text-[10px] text-white/50 mt-3 font-bold uppercase tracking-widest leading-relaxed">
              Live reports from people on the ground
            </p>
          </div>
          <div className="relative z-10 pt-4 flex justify-center">
            <span className="rounded-full border border-emerald-400/30 px-4 py-2 text-[9px] text-emerald-300 font-black uppercase tracking-widest group-hover:bg-emerald-500 group-hover:text-black transition-all">
              Open live feed
            </span>
          </div>
        </motion.button>
      </div>
    </div>
  );

  const renderTravelPlanner = () => {
    const modeOptions = [
      { id: 'car' as const, label: 'Car', icon: Car },
      { id: 'transit' as const, label: 'Public transport', icon: Bus },
      { id: 'taxi' as const, label: 'Taxi', icon: Car },
      { id: 'train' as const, label: 'Train', icon: Train },
      { id: 'walking' as const, label: 'Walking', icon: Footprints },
      { id: 'bicycle' as const, label: 'Bicycle', icon: Bike },
    ];
    const best = travelRecommendation?.best;
    const bestArrival = best
      ? new Date(new Date(best.departureTime).getTime() + best.durationWithTrafficSeconds * 1000).toISOString()
      : null;
    const bestDate = best?.departureTime.slice(0, 10);
    const bestDay = best ? new Date(`${bestDate}T12:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long' }) : '';
    const trafficColor = (classification: string) => classification === 'LOW' ? 'text-emerald-400' : classification === 'MODERATE' ? 'text-amber-400' : 'text-rose-400';

    return (
      <div className="flex flex-col h-full relative z-10 p-8 md:p-12 pb-28 space-y-8 overflow-y-auto custom-scrollbar">
        <div className="flex items-center space-x-6">
          <button onClick={() => navigateToView('categories')} aria-label="Back to modules" className="glass p-4 rounded-2xl hover:bg-white/10 transition-all border-white/5">
            <ChevronLeft className="w-6 h-6" />
          </button>
          <div>
            <p className="text-[10px] font-black uppercase tracking-[0.4em] text-white/40 mb-2">Journey Intelligence</p>
            <h2 className="text-4xl md:text-5xl font-black italic uppercase tracking-tighter">Best Time <span className="text-emerald-400">to Travel</span></h2>
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(320px,0.7fr)] gap-8 max-w-7xl w-full mx-auto">
          <form onSubmit={findBestTravelTime} className="glass rounded-[2.5rem] p-6 md:p-8 border-white/5 space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-3 items-end">
              <label className="space-y-2">
                <span className="text-[9px] font-black uppercase tracking-widest text-white/40">Source</span>
                <input required value={travelSource} onChange={(event) => setTravelSource(event.target.value)} placeholder="Starting location" className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:border-emerald-500/50 transition-all" />
              </label>
              <button type="button" onClick={swapTravelLocations} aria-label="Swap source and destination" className="glass p-3 rounded-xl hover:bg-white/10 transition-all border-white/5 mb-0.5">
                <ArrowLeftRight className="w-4 h-4 text-emerald-400" />
              </button>
              <label className="space-y-2">
                <span className="text-[9px] font-black uppercase tracking-widest text-white/40">Destination</span>
                <input required value={travelDestination} onChange={(event) => setTravelDestination(event.target.value)} placeholder="Where are you going?" className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:border-emerald-500/50 transition-all" />
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="space-y-2">
                <span className="text-[9px] font-black uppercase tracking-widest text-white/40">Travelling range — start date</span>
                <input required type="date" value={travelStartDate} onChange={(event) => setTravelStartDate(event.target.value)} className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:border-emerald-500/50 transition-all [color-scheme:dark]" />
              </label>
              <label className="space-y-2">
                <span className="text-[9px] font-black uppercase tracking-widest text-white/40">Travelling range — end date</span>
                <input required type="date" min={travelStartDate} value={travelEndDate} onChange={(event) => setTravelEndDate(event.target.value)} className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:border-emerald-500/50 transition-all [color-scheme:dark]" />
              </label>
            </div>

            <div className="space-y-3">
              <span className="text-[9px] font-black uppercase tracking-widest text-white/40">Travel mode</span>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {modeOptions.map(({ id, label, icon: Icon }) => (
                  <button type="button" key={id} onClick={() => setTravelMode(id)} className={cn("rounded-xl px-3 py-3 flex items-center justify-center gap-2 text-[10px] font-black uppercase tracking-wider transition-all border", travelMode === id ? "bg-emerald-500 text-black border-emerald-400" : "bg-white/5 text-white/50 border-white/5 hover:text-white hover:border-white/20")}>
                    <Icon className="w-4 h-4" /> {label}
                  </button>
                ))}
              </div>
            </div>

            <button type="submit" disabled={isTravelLoading} className="w-full bg-emerald-500 text-black rounded-xl py-4 text-xs font-black uppercase tracking-[0.25em] hover:bg-emerald-400 transition-all disabled:cursor-wait disabled:opacity-60">
              {isTravelLoading ? 'Calculating routes…' : 'Find Best Day and Time'}
            </button>
            {travelError && <p className="text-xs text-rose-300 leading-relaxed">{travelError}</p>}
            <p className="text-[10px] text-white/25 leading-relaxed">Evaluates traffic-aware routing for each available departure slot. Future estimates are labelled separately from live traffic.</p>
          </form>

          <div className="space-y-6">
            {travelRecommendation && best ? (
              <>
                <div className="glass rounded-[2.5rem] p-7 border-emerald-500/30 bg-emerald-500/5 space-y-6">
                  <div className="flex items-center justify-between">
                    <span className="text-[9px] font-black uppercase tracking-[0.3em] text-emerald-400">Best day and departure</span>
                    <Clock className="w-5 h-5 text-emerald-400" />
                  </div>
                  <p className="text-[9px] font-black uppercase tracking-widest text-emerald-300">{best.sourceState}</p>
                  <div>
                    <p className="text-sm text-white/50">{bestDay}, {bestDate && formatTravelDate(bestDate)}</p>
                    <p className="text-5xl font-black italic tracking-tighter mt-1">{formatTravelDateTime(best.departureTime)}</p>
                  </div>
                  <div className="grid grid-cols-3 gap-3 border-t border-white/10 pt-5">
                    <div><p className="text-[8px] text-white/30 uppercase tracking-widest">Journey</p><p className="font-black mt-1">{formatTravelDuration(best.durationWithTrafficSeconds)}</p></div>
                    <div><p className="text-[8px] text-white/30 uppercase tracking-widest">Traffic</p><p className={cn("font-black mt-1", trafficColor(best.trafficClassification))}>{best.trafficClassification}</p></div>
                    <div><p className="text-[8px] text-white/30 uppercase tracking-widest">Arrival</p><p className="font-black mt-1">{bestArrival && formatTravelDateTime(bestArrival)}</p></div>
                  </div>
                </div>
                <div className="glass rounded-[2.5rem] p-7 border-white/5 space-y-3">
                  <p className="text-[9px] font-black uppercase tracking-[0.3em] text-white/40">Why this time?</p>
                  <p className="text-sm text-white/65 leading-relaxed">
                    {formatTravelDateTime(best.departureTime)} has the lowest predicted travel time among the evaluated departures.
                    <br />Estimated journey: {formatTravelDuration(best.durationWithTrafficSeconds)}
                    <br />Normal journey: {formatTravelDuration(best.staticDurationSeconds)}
                    <br />Traffic impact: {best.trafficDelaySeconds >= 0 ? '+' : ''}{formatTravelDuration(best.trafficDelaySeconds)}
                    <br />Data: {travelRecommendation.dataSource}
                  </p>
                  {best.cached && <p className="text-[9px] text-amber-300/70 uppercase tracking-widest">Route result served from server cache</p>}
                  <p className="text-[9px] text-white/30 uppercase tracking-widest">Traffic data · Updated {formatTravelDateTime(travelRecommendation.updatedAt)}</p>
                </div>
              </>
            ) : (
              <div className="glass rounded-[2.5rem] p-8 border-white/5 min-h-[260px] flex flex-col items-center justify-center text-center space-y-4">
                <CalendarDays className="w-10 h-10 text-emerald-400/60" />
                <p className="text-xs font-black uppercase tracking-widest text-white/50">Your recommendation will appear here</p>
                <p className="text-xs text-white/30 max-w-xs">Enter a route and choose your preferred travel mode to compare departure windows.</p>
              </div>
            )}
          </div>
        </div>

        {travelRecommendation && best && (
          <div className="max-w-7xl w-full mx-auto space-y-6">
            <div className="glass rounded-[2.5rem] p-7 border-white/5">
              <div className="flex items-center justify-between mb-5">
                <div>
                  <p className="text-[9px] font-black uppercase tracking-[0.3em] text-white/40">Travel range calendar</p>
                  <h3 className="text-xl font-black uppercase italic tracking-tight mt-1">Days evaluated</h3>
                </div>
                <CalendarDays className="w-5 h-5 text-emerald-400" />
              </div>
              <div className="grid grid-cols-7 gap-2 mb-2">
                {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((day) => (
                  <span key={day} className="text-center text-[8px] font-black uppercase tracking-widest text-white/25">{day}</span>
                ))}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2">
                {travelRecommendation.evaluatedDates.map((candidate) => {
                  const isBest = candidate.date === bestDate;
                  const date = new Date(`${candidate.date}T12:00:00`);
                  return (
                    <div key={candidate.date} className={cn("rounded-xl p-3 text-center border transition-all", isBest ? "bg-emerald-500 text-black border-emerald-400 shadow-[0_0_20px_rgba(16,185,129,0.2)]" : "bg-white/5 border-white/5 text-white/60")}>
                      <p className="text-[9px] font-black uppercase tracking-widest">{date.toLocaleDateString('en-IN', { weekday: 'short' })}</p>
                      <p className="text-lg font-black mt-1">{date.getDate()}</p>
                      <p className={cn("text-[8px] uppercase tracking-widest mt-1", isBest ? "text-black/60" : "text-white/25")}>{isBest ? `${formatTravelDuration(candidate.bestDurationSeconds)} · Best day` : formatTravelDuration(candidate.bestDurationSeconds)}</p>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="glass rounded-[2.5rem] p-7 border-white/5">
            <div className="flex items-center justify-between mb-5">
              <div>
                <p className="text-[9px] font-black uppercase tracking-[0.3em] text-white/40">Alternative times</p>
                <h3 className="text-xl font-black uppercase italic tracking-tight mt-1">Compare departures</h3>
              </div>
              <span className="text-[9px] font-black uppercase tracking-widest text-white/30">{travelMode}</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {travelRecommendation.alternatives.map((alternative) => (
                <div key={alternative.departureTime} className="bg-white/5 border border-white/5 rounded-xl p-4 flex items-center justify-between">
                  <div><p className="text-lg font-black">{formatTravelDateTime(alternative.departureTime)}</p><p className="text-[9px] text-white/35 uppercase tracking-widest">{formatTravelDuration(alternative.durationWithTrafficSeconds)}</p></div>
                  <span className={cn("text-[9px] font-black uppercase tracking-widest", trafficColor(alternative.trafficClassification))}>{alternative.trafficClassification}</span>
                </div>
              ))}
            </div>
          </div>
          </div>
        )}
      </div>
    );
  };

  const renderRegional = () => {
    return (
      <Suspense fallback={<div className="relative z-10 p-6 text-sm text-white/60">Loading Regional Matrix…</div>}>
        <RegionalMatrixPanel
          areas={regionalAreas}
          onAddArea={(area) => setRegionalAreas(current => appendRegionalArea(current, area))}
          onRenameArea={(areaId, name) => setRegionalAreas(current =>
            current.map(area => area.id === areaId ? { ...area, name } : area),
          )}
          onRemoveArea={(areaId) => setRegionalAreas(current => current.filter(area => area.id !== areaId))}
          onClearAreas={() => {
            setRegionalAreas([]);
            setRegionalSelectionMode(null);
            setRegionalSelectionError(null);
          }}
          focusLayerId={activeLayerId}
          selectionMode={regionalSelectionMode}
          onPickOnMap={() => {
            setRegionalSelectionError(null);
            setRegionalSelectionMode('map');
          }}
          onDrawArea={() => {
            setRegionalSelectionError(null);
            setRegionalSelectionMode('draw');
          }}
          onCancelSelection={() => {
            setRegionalSelectionMode(null);
            setRegionalSelectionError(null);
          }}
          selectionError={regionalSelectionError}
          onClearSelectionError={() => setRegionalSelectionError(null)}
          onBack={() => {
            setRegionalSelectionMode(null);
            navigateToView('categories');
          }}
        />
      </Suspense>
    );
  };

  // Report Modal Component
  const ReportModal = () => (
    <AnimatePresence>
      {showReportModal && (
        <motion.div 
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80"
          onClick={() => setShowReportModal(false)}
        >
          <motion.div 
            initial={{ scale: 0.9, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.9, opacity: 0 }}
            onClick={(e) => e.stopPropagation()}
            className="glass rounded-3xl p-8 max-w-2xl w-full max-h-[80vh] overflow-auto border-white/10 space-y-6"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-2xl font-black uppercase italic tracking-tighter">Sample Executive Report</h2>
              <button 
                onClick={() => setShowReportModal(false)}
                className="p-2 hover:bg-white/10 rounded-xl transition-all"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <div className="space-y-4 text-sm leading-relaxed text-white/80">
              {reportContent.split('\n').map((line, i) => (
                line.trim() && (
                  <p key={i} className={cn(
                    line.includes('EXECUTIVE') || line.includes('Generated') ? 'font-black text-white text-xs uppercase tracking-widest' : '',
                    line.includes(':') && !line.includes('Generated') ? 'font-bold text-emerald-400' : ''
                  )}>
                    {line}
                  </p>
                )
              ))}
            </div>
            
            <button 
              onClick={() => {
                const element = document.createElement('a');
                element.setAttribute('href', 'data:text/plain;charset=utf-8,' + encodeURIComponent(reportContent));
                element.setAttribute('download', `urban_report_${formatDate(new Date())}.txt`);
                element.style.display = 'none';
                document.body.appendChild(element);
                element.click();
                document.body.removeChild(element);
              }}
              className="w-full glass-hover p-3 rounded-xl flex items-center justify-center space-x-2 border-white/5 hover:border-emerald-500/30 transition-all"
            >
              <Download className="w-4 h-4" />
              <span className="text-xs font-black uppercase tracking-widest">Download Report</span>
            </button>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  return (
    <div className={cn(
      "urban-app w-screen h-screen relative bg-[#050505] text-white font-sans selection:bg-emerald-500 selection:text-black",
      view === 'landing' || view === 'categories' ? "overflow-y-auto" : "overflow-hidden"
    )}>
      {/* Upload Success Toast */}
      <AnimatePresence>
        {showUploadSuccess && (
          <motion.div
            initial={{ opacity: 0, y: -20, x: -50 }}
            animate={{ opacity: 1, y: 0, x: 0 }}
            exit={{ opacity: 0, y: -20, x: -50 }}
            className="fixed top-24 left-8 z-50 glass rounded-2xl p-6 border-emerald-500/30 bg-emerald-500/5 space-y-3 max-w-sm"
          >
            <div className="flex items-center space-x-3">
              <motion.div
                animate={{ scale: [1, 1.2, 1] }}
                transition={{ duration: 0.6 }}
                className="w-8 h-8 rounded-full bg-emerald-500/20 flex items-center justify-center"
              >
                <Zap className="w-4 h-4 text-emerald-400" />
              </motion.div>
              <div>
                <p className="text-sm font-black text-emerald-400 uppercase tracking-widest">Dataset Loaded</p>
                <p className="text-xs text-white/60">{uploadedRowCount} data points imported</p>
              </div>
            </div>
            <p className="text-xs text-white/50 leading-relaxed">Heatmap is now displaying your custom dataset on the map.</p>
          </motion.div>
        )}
      </AnimatePresence>
      {/* Background Map (Visible in Map View or as Blur in others) */}
      <div className={cn(
        "fixed inset-0 top-0 left-0 w-screen h-screen z-0 map-viewport-container transition-all duration-1000",
        view === 'map' ? "opacity-100" : view === 'regional' ? "opacity-75" : "opacity-30 blur-md scale-110"
      )}>
        <MapContainer 
          center={[19.0760, 72.8777]} 
          zoom={12.5} 
          className="h-full w-full"
          zoomControl={false}
        >
          <MapResizeHandler />
          <ZoomControl position="bottomright" />
          <TileLayer
            attribution='&copy; <a href="https://www.esri.com/">Esri</a>'
            url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
          />
          {activeModule === 'urban' && <HeatmapLayer points={heatmapPoints} />}
          {((isReportMapPickMode || isUrbanPulseLocationPickMode || activeModule === 'urban' || activeModule === 'construction' || activeModule === 'lighting')
            || isSavedLocationPickMode)
            && !(view === 'regional' && regionalSelectionMode === 'draw')
            && <MapEvents onMapClick={handleMapClick} />}
          <MapSearchMarker location={searchedLocation} onSelect={handleSearchedLocation} />
          <SavedLocationMapFocus point={savedLocationMapFocus} />
          <RegionalAreaLayer
            areas={regionalAreas}
            active={view === 'regional' && regionalSelectionMode === 'draw'}
            visible={view === 'regional'}
            onAreaCreated={addRegionalPolygon}
            onSelectionError={setRegionalSelectionError}
          />
          {isUrbanPulseOpen && view === 'map' && activeModule === 'urban' && (
            <UrbanPulseMapLayer
              reports={urbanPulseReports}
              focus={urbanPulseMapFocus}
              draftLocation={urbanPulseLocation}
              onSelect={(report) => setUrbanPulseMapFocus(report)}
            />
          )}
          <DrawAOILayer
            active={view === 'map' && activeModule === 'construction'}
            onAOIChange={(geojson) => {
              setConstructionAOI(geojson);
              setConstructionResult(null);
              setConstructionError(null);
            }}
          />
          <ConstructionChangeLayer changeGeoJSON={constructionResult?.change_geojson ?? null} />
          
          {/* Reservoir Supply Lake Markers */}
          {activeModule === 'reservoirs' && reservoirSummary?.readings.map((lake) => {
            const isSelected = selectedLakeName === lake.reservoirName;
            const isGreen = lake.percentage >= 90;
            const isAmber = lake.percentage >= 70 && lake.percentage < 90;
            let colorHex = '#ef4444'; // Red
            if (isGreen) colorHex = '#10b981'; // Green
            else if (isAmber) colorHex = '#f59e0b'; // Amber

            return (
              <Marker
                key={`reservoir-${lake.reservoirName}`}
                position={[lake.latitude, lake.longitude]}
                title={`${lake.reservoirName} reservoir, ${lake.percentage.toFixed(1)}% full`}
                icon={L.divIcon({
                  className: 'custom-div-icon',
                  html: `<div class="relative flex items-center justify-center">
                    <div class="absolute w-6 h-6 rounded-full animate-ping" style="background-color: ${colorHex}; opacity: 0.2;"></div>
                    <div class="w-4 h-4 rounded-full border-2 border-white shadow-lg relative z-10" style="background-color: ${colorHex};"></div>
                  </div>`,
                  iconSize: [24, 24],
                  iconAnchor: [12, 12]
                })}
                eventHandlers={{
                  click: () => {
                    setSelectedLakeName(lake.reservoirName);
                  }
                }}
              >
                <Popup className="urban-popup">
                  <div className="p-3 bg-[#0a0a0a] text-white border border-white/10 rounded-xl shadow-2xl min-w-[150px]">
                    <p className="text-[9px] font-black uppercase tracking-widest text-emerald-400 mb-1">Mumbai Reservoir</p>
                    <h4 className="text-sm font-bold uppercase tracking-tight leading-none mb-1">{lake.reservoirName}</h4>
                    <div className="mt-2 pt-2 border-t border-white/5 space-y-1 text-xs">
                      <div className="flex justify-between">
                        <span className="text-white/40 font-bold uppercase text-[8px]">Stock %</span>
                        <span className="font-black text-emerald-400">{lake.percentage}%</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-white/40 font-bold uppercase text-[8px]">Stock Vol</span>
                        <span className="font-bold">{Math.round(lake.storageML).toLocaleString()} ML</span>
                      </div>
                      {lake.rainfall24h !== null && lake.rainfall24h > 0 && (
                        <div className="flex justify-between">
                          <span className="text-white/40 font-bold uppercase text-[8px]">24h Rain</span>
                          <span className="font-bold text-sky-400">+{lake.rainfall24h}mm</span>
                        </div>
                      )}
                    </div>
                  </div>
                </Popup>
              </Marker>
            );
          })}
          
          {activeModule === 'urban' && filteredData.map((point, idx) => (
            <Marker 
              key={`${activeLayerId}-${idx}`} 
              position={[point.latitude, point.longitude]}
              title={`${point.label || activeLayer.name} — ${activeLayer.name} sample`}
              icon={L.divIcon({
                className: 'custom-div-icon',
                html: `<div class="relative flex items-center justify-center">
                  ${selectedPoint === point ? '<div class="absolute w-10 h-10 rounded-full border-2 border-emerald-400 animate-ping opacity-80"></div>' : ''}
                  <div class="relative z-10 rounded-full ${selectedPoint === point ? 'w-6 h-6 bg-emerald-400 border-2 border-white shadow-[0_0_18px_rgba(16,185,129,0.9)]' : 'w-4 h-4 bg-white/10 border border-white/20 backdrop-blur-sm animate-pulse'}"></div>
                </div>`,
                iconSize: selectedPoint === point ? [40, 40] : [16, 16],
                iconAnchor: selectedPoint === point ? [20, 20] : [8, 8]
              })}
              eventHandlers={{
                click: (event) => {
                  event.originalEvent.stopPropagation();
                  setSelectedPoint(point);
                  handleMapClick(point.latitude, point.longitude);
                }
              }}
            >
            </Marker>
          ))}
        </MapContainer>
      </div>

      {/* Atmospheric Overlay */}
      <div className="fixed inset-0 z-[1] pointer-events-none bg-gradient-to-b from-black/60 via-transparent to-black/80" />

      {/* Dynamic View Rendering */}
      <AnimatePresence mode="wait">
        {view === 'landing' && (
          <motion.div key="landing" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, scale: 1.1 }} className="relative w-full">
            {renderLanding()}
          </motion.div>
        )}
        {view === 'categories' && (
          <motion.div key="categories" initial={{ opacity: 0, x: 50 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -50 }} className="h-full">
            {renderCategories()}
          </motion.div>
        )}
        {view === 'regional' && (
          <motion.div key="regional" initial={{ opacity: 0, y: 50 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -50 }} className="h-full">
            {renderRegional()}
          </motion.div>
        )}
        {view === 'travel' && (
          <motion.div key="travel" initial={{ opacity: 0, y: 30 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -30 }} className="h-full">
            {renderTravelPlanner()}
          </motion.div>
        )}
        {view === 'map' && (
          <motion.div
            key="map"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className={cn('urban-map-view h-full relative z-10 pointer-events-none', isInspectorOpen && 'urban-has-inspector')}
          >
            {/* Top Command Bar */}
            <header className="urban-command-bar absolute top-0 left-0 right-0 z-50 h-20 px-8 flex items-center justify-between pointer-events-none">
              <div className="urban-command-primary flex items-center space-x-12 pointer-events-auto">
                <button onClick={() => navigateToView('landing')} className="flex items-center space-x-3 group">
                  <div className="w-10 h-10 glass rounded-xl flex items-center justify-center border-emerald-500/30 group-hover:bg-emerald-500 group-hover:text-black transition-all">
                    <Globe className="w-6 h-6 text-emerald-400 group-hover:text-inherit" />
                  </div>
                  <div className="leading-none">
                    <h1 className="text-xl font-black tracking-tighter text-white uppercase italic">Urban<span className="text-emerald-400">Insight</span></h1>
                    <div className="flex items-center space-x-2 mt-1">
                      <p className="text-[8px] font-bold text-white/40 uppercase tracking-[0.2em]">Urban Intelligence Dashboard</p>
                    </div>
                  </div>
                </button>

                <div className="urban-search relative">
                  <div className={cn(
                    "glass rounded-2xl flex items-center px-4 py-2 transition-all duration-500 border-white/5",
                    isSearchFocused ? "w-96 border-emerald-500/30 shadow-[0_0_20px_rgba(16,185,129,0.1)]" : "w-64"
                  )}>
                    <Search className="w-4 h-4 text-white/40 mr-3 flex-shrink-0" />
                    <input
                      type="text"
                      value={searchQuery}
                      placeholder="Search urban nodes..."
                      onFocus={() => setIsSearchFocused(true)}
                      onChange={(event) => {
                        setSearchQuery(event.target.value);
                        setSearchError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          executeLocationSearch();
                        } else if (event.key === 'ArrowDown' && searchSuggestions.length > 0) {
                          event.preventDefault();
                          setSelectedSuggestionIndex((current) => Math.min(current + 1, searchSuggestions.length - 1));
                        } else if (event.key === 'ArrowUp' && searchSuggestions.length > 0) {
                          event.preventDefault();
                          setSelectedSuggestionIndex((current) => Math.max(current - 1, 0));
                        } else if (event.key === 'Escape') {
                          setSearchSuggestions([]);
                          setSelectedSuggestionIndex(-1);
                          setIsSearchFocused(false);
                        }
                      }}
                      className="bg-transparent border-none outline-none text-xs font-medium w-full placeholder:text-white/20"
                    />
                    {isSearchLoading && <Loader2 className="w-3.5 h-3.5 text-emerald-400 animate-spin flex-shrink-0" />}
                  </div>

                  {isSearchFocused && (searchSuggestions.length > 0 || searchError) && (
                    <div className="absolute top-full left-0 right-0 mt-2 glass rounded-2xl p-2 border-white/10 shadow-2xl z-[60]">
                      {searchSuggestions.map((suggestion, index) => (
                        <button
                          key={suggestion.placeId}
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => handleSearchedLocation(suggestion)}
                          className={cn(
                            "w-full text-left rounded-xl px-3 py-2.5 transition-colors",
                            index === selectedSuggestionIndex ? "bg-emerald-500/15 text-white" : "text-white/65 hover:bg-white/5 hover:text-white"
                          )}
                        >
                          <span className="block text-[10px] font-bold leading-tight">{suggestion.displayName}</span>
                          <span className="block text-[8px] uppercase tracking-widest text-white/30 mt-1">Location match</span>
                        </button>
                      ))}
                      {searchSuggestions.length === 0 && searchError && (
                        <p className="px-3 py-2 text-[10px] font-bold text-rose-400">{searchError}</p>
                      )}
                    </div>
                  )}
                </div>

                {/* Module Switcher: Urban Layers vs Construction Monitoring */}
                <div className="glass rounded-2xl p-1 flex items-center gap-1 border-white/5 ui-module-tabs urban-module-tabs">
                  <button
                    onClick={() => navigateToView('map', 'urban')}
                    className={cn(
                      "ui-module-tab flex items-center justify-center gap-2 px-3 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all",
                      activeModule === 'urban' ? "bg-emerald-500 text-black" : "text-white/55 hover:text-white/85"
                    )}
                  >
                    <Layers className="w-3.5 h-3.5 shrink-0" />
                    <span>Urban Layers</span>
                  </button>
                  <button
                    onClick={() => navigateToView('map', 'construction')}
                    className={cn(
                      "ui-module-tab flex items-center justify-center gap-2 px-3 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all",
                      activeModule === 'construction' ? "bg-emerald-500 text-black" : "text-white/55 hover:text-white/85"
                    )}
                  >
                    <HardHat className="w-3.5 h-3.5 shrink-0" />
                    <span>Construction</span>
                  </button>
                  <button
                    onClick={() => {
                      navigateToView('map', 'reservoirs');
                      setSelectedLakeName(null);
                    }}
                    className={cn(
                      "ui-module-tab flex items-center justify-center gap-2 px-3 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all",
                      activeModule === 'reservoirs' ? "bg-emerald-500 text-black" : "text-white/55 hover:text-white/85"
                    )}
                  >
                    <Droplet className="w-3.5 h-3.5 shrink-0" />
                    <span>Reservoirs</span>
                  </button>
                  <button
                    onClick={() => navigateToView('map', 'lighting')}
                    className={cn(
                      "ui-module-tab flex items-center justify-center gap-2 px-3 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all",
                      activeModule === 'lighting' ? "bg-emerald-500 text-black" : "text-white/55 hover:text-white/85"
                    )}
                  >
                    <Moon className="w-3.5 h-3.5 shrink-0" />
                    <span>Lighting</span>
                  </button>
                </div>
              </div>

              <div className="urban-user-actions flex items-center space-x-4 pointer-events-auto">
                <button aria-label="Notifications" onClick={openSavedLocations} className="ui-icon-button glass glass-hover">
                  <Bell className="w-5 h-5 text-white/60" />
                </button>
                <div className="session-id-pill glass" role="status" aria-live="polite">
                  <span className={cn("session-id-dot", anonymousSession ? "bg-emerald-400" : sessionError ? "bg-rose-400" : "bg-amber-400 animate-pulse")} />
                  <span>
                    {anonymousSession
                      ? `Anonymous ID: ${anonymousSession.display_id}`
                      : sessionLoading
                        ? 'Assigning ID…'
                        : 'Session unavailable'}
                  </span>
                  {sessionError && (
                    <button
                      type="button"
                      onClick={() => void initializeAnonymousSession()}
                      className="ml-1 text-emerald-300 underline hover:text-emerald-200"
                    >
                      Retry
                    </button>
                  )}
                </div>
              </div>
            </header>

            <div className="urban-layer-deck absolute left-4 lg:left-8 top-24 bottom-16 w-[min(20rem,calc(100vw-2rem))] z-40 flex flex-col space-y-6 pointer-events-auto">
              <Suspense fallback={<div className="ui-panel text-xs text-white/55">Loading map controls…</div>}>
              {activeModule === 'reservoirs' ? (
                <ReservoirControlPanel
                  summary={reservoirSummary}
                  selectedLakeName={selectedLakeName}
                  onSelectLake={setSelectedLakeName}
                  onTriggerScrape={handleTriggerReservoirScrape}
                  isScraping={isScrapingReservoir}
                  scrapeError={scrapeReservoirError}
                  scrapeSuccess={scrapeReservoirSuccess}
                />
              ) : activeModule === 'construction' ? (
                <ConstructionControlPanel
                  hasAOI={!!constructionAOI}
                  isChecking={isCheckingConstruction}
                  lookbackDays={lookbackDays}
                  setLookbackDays={setLookbackDays}
                  baselineOffsetDays={baselineOffsetDays}
                  setBaselineOffsetDays={setBaselineOffsetDays}
                  maxCloudCover={maxCloudCover}
                  setMaxCloudCover={setMaxCloudCover}
                  onCheck={handleCheckConstruction}
                  onClearAOI={handleClearConstructionAOI}
                  error={constructionError}
                />
              ) : activeModule === 'lighting' ? (
                <LightingControlPanel />
              ) : (
                <>
              {/* Layer Deck */}
              <div className="ui-panel urban-layer-panel flex flex-col space-y-6 border-white/5 overflow-y-auto max-h-[calc(100vh-8rem)] scrollbar-thin">
                <div className="ui-panel-header">
                  <div className="flex items-center space-x-2">
                    <Layers className="ui-panel-icon" />
                    <h2 className="ui-panel-title">Urban Layers</h2>
                  </div>
                  <span className="ui-status-badge ui-status-badge--emerald">Active</span>
                </div>

                <p className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-[9px] leading-relaxed text-white/55">
                  Select a map point for location-specific readings, or use Regional Matrix to compare measurements across areas.
                </p>

                <div className="urban-layer-list grid grid-cols-1 gap-3">
                  {URBAN_LAYERS.map((layer) => (
                    <button
                      key={layer.id}
                      onClick={() => {
                        setActiveLayerId(layer.id);
                        setSelectedPoint(null);
                        selectedLocationRequestKeyRef.current = null;
                        setClickedPoint(null);
                      }}
                      className={cn(
                        "flex items-center min-h-16 p-3 rounded-2xl transition-all duration-300 group relative overflow-hidden",
                        activeLayerId === layer.id 
                          ? "bg-emerald-500/10 border border-emerald-500/30 shadow-[0_0_20px_rgba(16,185,129,0.05)]" 
                          : "hover:bg-white/5 border border-transparent"
                      )}
                    >
                      {activeLayerId === layer.id && (
                        <motion.div 
                          layoutId="active-glow"
                          className="absolute inset-0 bg-gradient-to-r from-emerald-500/10 to-transparent pointer-events-none"
                        />
                      )}
                      <div className={cn(
                        "p-2.5 rounded-xl mr-4 transition-all duration-500",
                        activeLayerId === layer.id ? "bg-emerald-500 text-black shadow-[0_0_15px_rgba(16,185,129,0.5)]" : "bg-white/5 text-white/40 group-hover:text-white"
                      )}>
                        {layer.id === 'traffic' && <Activity className="w-4 h-4" />}
                        {layer.id === 'pollution' && <Wind className="w-4 h-4" />}
                        {layer.id === 'population' && <Users className="w-4 h-4" />}
                        {layer.id === 'crime' && <ShieldAlert className="w-4 h-4" />}
                      </div>
                      <div className="flex-1 text-left">
                        <p className={cn("text-xs font-black uppercase tracking-wider", activeLayerId === layer.id ? "text-white" : "text-white/60")}>{layer.name}</p>
                        <p className="text-[9px] text-white/30 mt-0.5 font-medium">{layer.description}</p>
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Ingestion Deck removed */}
              </>
              )}
              </Suspense>
            </div>

            {/* Right Analytics Deck */}

            <AnimatePresence>
              {isInspectorOpen && (
                <Suspense fallback={<div className="urban-inspector-deck absolute right-4 top-24 p-4 text-xs text-white/55">Loading analysis panel…</div>}>
                <motion.div
                  initial={{ opacity: 0, x: 28 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 28 }}
                  transition={{ duration: 0.28, ease: 'easeOut' }}
                  className={cn(
                    "urban-inspector-deck absolute top-24 bottom-24 z-40 flex flex-col space-y-6 pointer-events-auto",
                    "right-4 lg:right-8 w-[min(20rem,calc(100vw-2rem))]"
                  )}
                >
              {activeModule === 'reservoirs' ? (
                <ReservoirResultsPanel
                  selectedLake={reservoirSummary?.readings.find(r => r.reservoirName === selectedLakeName) || null}
                  citywidePercentage={reservoirSummary?.overallUsefulStoragePercent ?? null}
                  lastUpdated={reservoirSummary?.lastUpdated ?? null}
                  history={reservoirHistory}
                  overflowEvents={reservoirOverflows}
                  historyDays={reservoirHistoryDays}
                  setHistoryDays={setReservoirHistoryDays}
                  isLoadingHistory={isLoadingReservoirHistory}
                  onClose={() => setSelectedLakeName(null)}
                />
              ) : activeModule === 'construction' ? (
                <ConstructionResultsPanel 
                  result={constructionResult} 
                  isChecking={isCheckingConstruction} 
                  clickedPoint={clickedPoint}
                  isGeocoding={isGeocoding}
                  onClearLocation={() => {
                    setSelectedPoint(null);
                    selectedLocationRequestKeyRef.current = null;
                    setClickedPoint(null);
                  }}
                />
              ) : activeModule === 'lighting' ? (
                <LightingResultsPanel
                  result={lightingResult}
                  isLoading={isLightingLoading}
                  error={lightingError}
                  clickedPoint={clickedPoint}
                  isGeocoding={isGeocoding}
                  onClearLocation={() => {
                    setSelectedPoint(null);
                    selectedLocationRequestKeyRef.current = null;
                    setClickedPoint(null);
                  }}
                />
              ) : (
              <div className="ui-panel urban-inspector-panel flex flex-col max-h-[calc(100vh-12rem)] overflow-y-auto pr-3 border-white/5 shadow-2xl">
                <div className="flex items-center justify-between mb-8">
                  <div className="flex items-center space-x-3">
                    <div className="w-2 h-2 rounded-full bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.8)]" />
                    <h3 className="text-[10px] font-black text-white/40 uppercase tracking-[0.3em]">Location Inspector</h3>
                  </div>
                  <div className="flex items-center space-x-2 glass px-3 py-1 rounded-full border-white/5">
                    <Zap className="w-3 h-3 text-emerald-400" />
                    <span className="text-[8px] font-black text-emerald-400 uppercase tracking-widest">Location-specific</span>
                  </div>
                </div>

                <div className="mb-4">
                  {clickedPoint ? (
                    <>
                      <div className="flex items-center justify-between mb-4">
                        <h4 className="text-sm font-black tracking-tighter text-emerald-400 uppercase italic">Location Selected</h4>
                        <button 
                          onClick={() => {
                            setSelectedPoint(null);
                            selectedLocationRequestKeyRef.current = null;
                            setClickedPoint(null);
                          }}
                          className="p-1.5 hover:bg-white/5 rounded-lg transition-all"
                        >
                          <X className="w-4 h-4 text-white/40 hover:text-white" />
                        </button>
                      </div>
                      {isGeocoding ? (
                        <div className="flex items-center space-x-2 py-1 mb-4">
                          <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
                          <span className="text-[10px] font-black uppercase tracking-widest text-white/45 animate-pulse">Resolving location...</span>
                        </div>
                      ) : (
                        <h3 className="text-xl font-black tracking-tighter text-white uppercase italic leading-none mb-4 truncate">{clickedPoint.label}</h3>
                      )}
                      
                      <div className="space-y-4 max-h-[calc(100vh-22rem)] overflow-y-auto pr-2 custom-scrollbar">
                        {/* Traffic Congestion Card */}
                        <div className={cn("ui-card ui-inspector-card space-y-2 bg-white/[0.02]", activeLayerId !== 'traffic' && "hidden")}>
                          <div className="flex items-center justify-between">
                            <div className="flex items-center space-x-2 text-[10px] font-black uppercase tracking-wider text-red-400">
                              <Activity className="w-3.5 h-3.5" />
                              <span>Traffic Congestion</span>
                            </div>
                            {isTrafficLoading ? (
                              <Loader2 className="w-3 h-3 animate-spin text-red-400" />
                            ) : trafficError ? (
                              <span className="text-[8px] font-black text-rose-500 uppercase">Error</span>
                            ) : trafficData?.status === 'no_segment_found' ? (
                              <span className="text-[8px] font-black text-white/30 uppercase">N/A</span>
                            ) : (
                              <span className="text-xs font-black text-white">{trafficData?.congestion_percentage}%</span>
                            )}
                          </div>
                          {isTrafficLoading ? (
                            <div className="h-4 bg-white/5 rounded animate-pulse w-2/3" />
                          ) : trafficError ? (
                            <p className="text-[10px] text-rose-400/80 leading-tight">Unavailable for this location</p>
                          ) : trafficData?.status === 'no_segment_found' ? (
                            <p className="text-[10px] text-white/30 leading-tight">No road segment traffic data for this location</p>
                          ) : (
                            <div className="space-y-1">
                              <div className="w-full bg-white/5 rounded-full h-1.5 overflow-hidden">
                                <div 
                                  className="bg-red-500 h-full rounded-full transition-all duration-500" 
                                  style={{ width: `${trafficData?.congestion_percentage}%` }}
                                />
                              </div>
                              <p className="text-[9px] text-white/45 leading-tight">
                                Flow Speed: <span className="font-mono text-white/70">{trafficData?.current_speed} km/h</span> (free flow: {trafficData?.free_flow_speed} km/h)
                              </p>
                              {trafficData?.road_name && (
                                <p className="text-[8px] text-white/30 font-medium italic truncate">Road: {trafficData.road_name}</p>
                              )}
                            </div>
                          )}
                          {trafficData && (
                            <div className="border-t border-white/5 pt-2 text-[8px] leading-relaxed text-white/40">
                              <p>
                                {providerStatusLabel(trafficData.status, trafficData.is_mock) !== 'DEMO' && (
                                  <>
                                    <span className={cn(
                                      "font-black uppercase",
                                      providerStatusLabel(trafficData.status, trafficData.is_mock) === 'SOURCE'
                                        ? "text-emerald-300"
                                        : "text-rose-300",
                                    )}>
                                      {providerStatusLabel(trafficData.status, trafficData.is_mock)}
                                    </span>
                                    {' · '}
                                  </>
                                )}
                                {trafficData.source}
                              </p>
                              {trafficData.observed_at && <p>Observed: {formatSourceTimestamp(trafficData.observed_at)}</p>}
                              <p>Fetched: {formatSourceTimestamp(trafficData.fetched_at)}</p>
                            </div>
                          )}
                        </div>

                        {/* Air Quality (AQI) Card */}
                        <div className={cn("ui-card ui-inspector-card space-y-2 bg-white/[0.02]", activeLayerId !== 'pollution' && "hidden")}>
                          <div className="flex items-center justify-between">
                            <div className="flex items-center space-x-2 text-[10px] font-black uppercase tracking-wider text-emerald-400">
                              <Wind className="w-3.5 h-3.5" />
                              <span>Air Quality (AQI)</span>
                            </div>
                            {isAqiLoading ? (
                              <Loader2 className="w-3 h-3 animate-spin text-emerald-400" />
                            ) : aqiError ? (
                              <span className="text-[8px] font-black text-rose-500 uppercase">Error</span>
                            ) : (
                              <span className="text-xs font-black text-white">{aqiData?.aqi}</span>
                            )}
                          </div>
                          {isAqiLoading ? (
                            <div className="h-4 bg-white/5 rounded animate-pulse w-2/3" />
                          ) : aqiError ? (
                            <p className="text-[10px] text-rose-400/80 leading-tight">Unavailable for this location</p>
                          ) : (
                            <div className="space-y-1">
                              <p className="text-[9px] text-white/45 leading-tight">
                                Station: <span className="text-white/70 font-bold">{aqiData?.station_name}</span>
                              </p>
                              <div className="flex items-center justify-between text-[9px] text-white/45">
                                <span>Distance: {aqiData?.distance_km} km</span>
                                {aqiData?.distance_km > 10 && (
                                  <span className="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-400 text-[8px] uppercase font-black">Regional Reading</span>
                                )}
                              </div>
                            </div>
                          )}
                          {aqiData && (
                            <div className="border-t border-white/5 pt-2 text-[8px] leading-relaxed text-white/40">
                              <p>
                                {providerStatusLabel(aqiData.status, aqiData.is_mock) !== 'DEMO' && (
                                  <>
                                    <span className={cn(
                                      "font-black uppercase",
                                      providerStatusLabel(aqiData.status, aqiData.is_mock) === 'SOURCE'
                                        ? "text-emerald-300"
                                        : "text-rose-300",
                                    )}>
                                      {providerStatusLabel(aqiData.status, aqiData.is_mock)}
                                    </span>
                                    {' · '}
                                  </>
                                )}
                                {aqiData.source}
                              </p>
                              {aqiData.observed_at && <p>Observed: {formatSourceTimestamp(aqiData.observed_at)}</p>}
                              <p>Fetched: {formatSourceTimestamp(aqiData.fetched_at)}</p>
                            </div>
                          )}
                        </div>

                        {/* Population Density Card */}
                        <div className={cn("ui-card ui-inspector-card space-y-1.5 bg-white/[0.02]", activeLayerId !== 'population' && "hidden")}>
                          <div className="flex items-center justify-between">
                            <div className="flex items-center space-x-2 text-[10px] font-black uppercase tracking-wider text-blue-400">
                              <Users className="w-3.5 h-3.5" />
                              <span>Population Density</span>
                            </div>
                            {isStaticLoading ? (
                              <Loader2 className="w-3 h-3 animate-spin text-blue-400" />
                            ) : staticError ? (
                              <span className="text-[8px] font-black text-rose-500 uppercase">Error</span>
                            ) : (
                              <span className="text-xs font-black text-blue-200">{staticLayersData?.population_density_2020?.toLocaleString()} / km²</span>
                            )}
                          </div>
                          {isStaticLoading ? (
                            <div className="h-4 bg-white/5 rounded animate-pulse w-2/3" />
                          ) : staticError ? (
                            <p className="text-[10px] text-rose-400/80 leading-tight">Unavailable for this location</p>
                          ) : (
                            <p className="text-[9px] text-white/45 leading-tight">
                              Seeded reference for nearest zone: <span className="text-white/70 font-bold">{staticLayersData?.zone_name}</span>; not a dated provider estimate.
                            </p>
                          )}
                        </div>

                        {/* Crime Hotspots Card */}
                        <div className={cn("ui-card ui-inspector-card space-y-1.5 bg-white/[0.02]", activeLayerId !== 'crime' && "hidden")}>
                          <div className="flex items-center justify-between">
                            <div className="flex items-center space-x-2 text-[10px] font-black uppercase tracking-wider text-amber-400">
                              <ShieldAlert className="w-3.5 h-3.5" />
                              <span>Crime Hotspots</span>
                            </div>
                            {isStaticLoading ? (
                              <Loader2 className="w-3 h-3 animate-spin text-amber-400" />
                            ) : staticError ? (
                              <span className="text-[8px] font-black text-rose-500 uppercase">Error</span>
                            ) : (
                              <span className="text-xs font-black text-amber-200">{staticLayersData?.annual_crime_rate_2025?.toFixed(1)}</span>
                            )}
                          </div>
                          {isStaticLoading ? (
                            <div className="h-4 bg-white/5 rounded animate-pulse w-2/3" />
                          ) : staticError ? (
                            <p className="text-[10px] text-rose-400/80 leading-tight">Unavailable for this location</p>
                          ) : (
                            <p className="text-[9px] text-white/45 leading-tight">
                              Seeded reference: <span className="text-white/70 font-bold">{staticLayersData?.annual_crime_rate_2025?.toFixed(1)} incidents/10k pop</span>; not an authoritative crime-data feed.
                            </p>
                          )}
                        </div>

                        {/* Location Metadata */}
                        <div className="grid grid-cols-2 gap-3 pt-2">
                          <div className="glass p-3 rounded-xl border-white/5 text-[9px] font-mono text-white/45 bg-white/[0.01]">
                            <p className="text-[8px] font-black uppercase tracking-widest mb-1 text-white/30">Latitude</p>
                            <p className="text-emerald-400">{clickedPoint.lat.toFixed(4)}</p>
                          </div>
                          <div className="glass p-3 rounded-xl border-white/5 text-[9px] font-mono text-white/45 bg-white/[0.01]">
                            <p className="text-[8px] font-black uppercase tracking-widest mb-1 text-white/30">Longitude</p>
                            <p className="text-emerald-400">{clickedPoint.lng.toFixed(4)}</p>
                          </div>
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <h4 className="text-2xl font-black tracking-tighter text-white uppercase italic leading-none mt-2">
                        {activeLayer.name}
                      </h4>
                      <p className="text-[10px] text-white/45 mt-4 leading-relaxed">
                        Select a location on the map to view zone-level metrics.
                      </p>
                    </>
                  )}
                </div>
              </div>
              )}
                </motion.div>
                </Suspense>
              )}
            </AnimatePresence>


            {/* Bottom Status Rail */}
            <footer className="urban-status-rail absolute bottom-0 left-0 right-0 z-50 h-12 px-8 flex items-center justify-between pointer-events-none">
              <div className="flex items-center space-x-6 pointer-events-auto">
                <div className="flex items-center space-x-2">
                  <Cpu className="w-3 h-3 text-emerald-400" />
                  <span className="text-[9px] font-black uppercase tracking-widest text-white/40">Map Data: Active</span>
                </div>
                <div className="flex items-center space-x-2">
                  <Maximize2 className="w-3 h-3 text-white/40" />
                  <span className="text-[9px] font-black uppercase tracking-widest text-white/40">Region: Mumbai samples</span>
                </div>
                <div className="flex items-center space-x-2">
                  <Settings className="w-3 h-3 text-white/40" />
                  <span className="text-[9px] font-black uppercase tracking-widest text-white/40">Layer: {activeLayer.name}</span>
                </div>
              </div>

              <div className="glass rounded-full px-6 py-1 flex items-center space-x-8 pointer-events-auto border-white/5">
                <div className="flex items-center space-x-2">
                  <div className="w-2 h-2 rounded-full bg-emerald-500" />
                  <span className="text-[9px] font-black uppercase tracking-widest text-emerald-400">
                    Transport: {window.location.protocol === 'https:' ? 'HTTPS' : 'HTTP'}
                  </span>
                </div>
                <div className="flex items-center space-x-2">
                  <div className="w-2 h-2 rounded-full bg-emerald-400" />
                  <span className="text-[9px] font-black uppercase tracking-widest text-emerald-300 font-mono">
                    {anonymousSession
                      ? `Anonymous ID: ${anonymousSession.display_id}`
                      : sessionLoading
                        ? 'Session: Assigning…'
                        : 'Session: Unavailable'}
                  </span>
                </div>
              </div>
            </footer>

            {/* Floating Legend (Minimal) */}
            <div className="urban-map-legend absolute bottom-[7.5rem] left-1/2 -translate-x-1/2 z-40 glass rounded-full px-8 py-3 flex items-center space-x-8 border-white/5 pointer-events-auto">
              <div className="flex items-center space-x-3">
                <div className="w-3 h-3 rounded-full bg-[#ef4444] shadow-[0_0_10px_rgba(239,68,68,0.5)]" />
                <span className="text-[9px] font-black uppercase tracking-widest text-white/60">Critical</span>
              </div>
              <div className="flex items-center space-x-3">
                <div className="w-3 h-3 rounded-full bg-[#eab308] shadow-[0_0_10px_rgba(234,179,8,0.5)]" />
                <span className="text-[9px] font-black uppercase tracking-widest text-white/60">Moderate</span>
              </div>
              <div className="flex items-center space-x-3">
                <div className="w-3 h-3 rounded-full bg-[#22c55e] shadow-[0_0_10px_rgba(34,197,94,0.5)]" />
                <span className="text-[9px] font-black uppercase tracking-widest text-white/60">Stable</span>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <nav className={cn("urban-quick-actions", view === 'map' && "urban-quick-actions--map")} aria-label="Quick navigation">
        <button
          type="button"
          onClick={() => navigateToView('map', 'urban')}
          className="urban-mobile-only-action urban-quick-action glass"
          aria-label="Open map"
        >
          <Layers className="h-4 w-4" />
          <span>Map</span>
        </button>
        <button
          type="button"
          onClick={() => navigateToView('categories')}
          className="urban-mobile-only-action urban-quick-action glass"
          aria-label="Open all modules"
        >
          <Database className="h-4 w-4" />
          <span>Modules</span>
        </button>
        <button
          type="button"
          onClick={openReports}
          className="urban-quick-action urban-reports-action glass rounded-2xl px-4 py-2.5 border-violet-400/30 shadow-2xl hover:bg-violet-500/10 transition-all text-left shrink-0"
        >
          <span className="urban-quick-action-content">
            <FileText className="h-3.5 w-3.5 text-violet-300" />
            <span>Reports</span>
          </span>
          <p>Analytics &amp; PDF</p>
        </button>
        <button
          type="button"
          onClick={openSavedLocations}
          className="urban-quick-action urban-saved-action glass rounded-2xl px-4 py-2.5 border-sky-400/30 shadow-2xl hover:bg-sky-500/10 transition-all text-left shrink-0"
        >
          <span className="urban-quick-action-content">
            <MapPin className="h-3.5 w-3.5 text-sky-300" />
            <span>Saved Places</span>
            {savedLocationsUnreadCount > 0 && (
              <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[8px] font-black text-white">{savedLocationsUnreadCount}</span>
            )}
          </span>
          <p>Personal alerts</p>
        </button>
        <button
          type="button"
          onClick={() => setIsUrbanPulseOpen(true)}
          className="urban-quick-action urban-pulse-action glass rounded-2xl px-4 py-2.5 border-emerald-400/30 shadow-2xl hover:bg-emerald-500/10 transition-all text-left shrink-0"
        >
          <span className="urban-quick-action-content">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span>UrbanPulse</span>
          </span>
          <p>Public civic reports</p>
        </button>
      </nav>

      <UrbanPulsePanel
        open={isUrbanPulseOpen}
        onClose={() => setIsUrbanPulseOpen(false)}
        initialLocation={urbanPulseLocation}
        onLocationChange={setUrbanPulseLocation}
        onRequestMapPick={() => {
          setIsUrbanPulseOpen(false);
          setIsUrbanPulseLocationPickMode(true);
          navigateToView('map', 'urban');
        }}
        onFocusReport={focusUrbanPulseReport}
        onReportsChange={setUrbanPulseReports}
        sessionDisplayId={anonymousSession?.display_id ?? null}
        sessionLoading={sessionLoading}
        sessionError={sessionError}
        onRetrySession={() => void initializeAnonymousSession()}
      />
      <div className="session-mobile-pill glass" role="status">
        {anonymousSession ? `ID: ${anonymousSession.display_id}` : sessionLoading ? 'Assigning ID…' : 'ID unavailable'}
      </div>
      <SavedLocationsPanel
        open={isSavedLocationsOpen}
        onClose={() => {
          setIsSavedLocationsOpen(false);
          setIsSavedLocationPickMode(false);
        }}
        onRequestMapPick={() => {
          setIsSavedLocationsOpen(false);
          setIsSavedLocationPickMode(true);
          navigateToView('map', 'urban');
        }}
        selectedPoint={savedLocationSelectedPoint}
        onSelectedPointConsumed={() => setSavedLocationSelectedPoint(null)}
        onUnreadCountChange={setSavedLocationsUnreadCount}
        onFocusLocation={(point) => setSavedLocationMapFocus(point)}
      />
      {isReportsOpen && (
        <Suspense fallback={<div className="fixed inset-0 z-[95] bg-black/70" aria-label="Loading reports" />}>
          <ReportsPanel
            open
            onClose={() => {
              setIsReportsOpen(false);
              setIsReportMapPickMode(false);
            }}
            availableAreas={regionalAreas}
            mapPoint={reportMapPoint}
            onRequestMapPick={() => {
              setIsReportsOpen(false);
              setIsReportMapPickMode(true);
              navigateToView('map', activeModule);
            }}
            onMapPointConsumed={() => setReportMapPoint(null)}
          />
        </Suspense>
      )}

      <style dangerouslySetInnerHTML={{ __html: `
        .leaflet-container {
          background: #050505 !important;
        }
        .custom-popup .leaflet-popup-content-wrapper {
          background: rgba(0,0,0,0.8);
          backdrop-filter: blur(10px);
          border: 1px solid rgba(255,255,255,0.1);
          border-radius: 16px;
          color: white;
          padding: 8px;
        }
        .custom-popup .leaflet-popup-tip {
          background: rgba(0,0,0,0.8);
        }
        input[type='range']::-webkit-slider-thumb {
          width: 16px;
          height: 16px;
          background: #10b981;
          border-radius: 50%;
          cursor: pointer;
          appearance: none;
          border: 2px solid #050505;
          box-shadow: 0 0 10px rgba(16,185,129,0.5);
        }
      `}} />
    </div>
  );
}
