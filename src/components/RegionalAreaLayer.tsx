import L from 'leaflet';
import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';
import 'leaflet-draw';
import 'leaflet-draw/dist/leaflet.draw.css';
import {
  getRegionalPolygonCentroid,
  validateRegionalPolygon,
  type RegionalArea,
} from '../lib/regionalMatrix';

interface RegionalAreaLayerProps {
  areas: RegionalArea[];
  active: boolean;
  visible: boolean;
  onAreaCreated: (polygon: GeoJSON.Polygon, centroid: { latitude: number; longitude: number }) => void;
  onSelectionError: (message: string | null) => void;
}

const AREA_COLORS = ['#34d399', '#60a5fa', '#fbbf24', '#f472b6', '#a78bfa'];

export default function RegionalAreaLayer({
  areas,
  active,
  visible,
  onAreaCreated,
  onSelectionError,
}: RegionalAreaLayerProps) {
  const map = useMap();
  const drawGroupRef = useRef<L.FeatureGroup | null>(null);
  const displayGroupRef = useRef<L.FeatureGroup | null>(null);
  const drawControlRef = useRef<L.Control.Draw | null>(null);
  const activeRef = useRef(false);
  const callbacksRef = useRef({ onAreaCreated, onSelectionError });
  callbacksRef.current = { onAreaCreated, onSelectionError };

  useEffect(() => {
    const drawGroup = new L.FeatureGroup();
    const displayGroup = new L.FeatureGroup();
    map.addLayer(drawGroup);
    map.addLayer(displayGroup);
    drawGroupRef.current = drawGroup;
    displayGroupRef.current = displayGroup;

    const drawControl = new L.Control.Draw({
      position: 'bottomright',
      draw: {
        polygon: {
          allowIntersection: false,
          showArea: false,
          shapeOptions: { color: '#34d399', weight: 2, fillOpacity: 0.12 },
        },
        rectangle: {
          showArea: false,
          shapeOptions: { color: '#34d399', weight: 2, fillOpacity: 0.12 },
        },
        circle: false,
        circlemarker: false,
        marker: false,
        polyline: false,
      },
      edit: {
        featureGroup: drawGroup,
        edit: false,
        remove: false,
      },
    });
    drawControlRef.current = drawControl;

    const handleCreated = (event: L.DrawEvents.Created) => {
      const layer = event.layer as L.Polygon;
      const polygon = layer.toGeoJSON().geometry as GeoJSON.Polygon;
      const validationError = validateRegionalPolygon(polygon);
      if (validationError) {
        callbacksRef.current.onSelectionError(validationError);
        drawGroup.clearLayers();
        return;
      }
      callbacksRef.current.onSelectionError(null);
      drawGroup.clearLayers();
      callbacksRef.current.onAreaCreated(polygon, getRegionalPolygonCentroid(polygon));
    };

    map.on(L.Draw.Event.CREATED, handleCreated);

    return () => {
      map.off(L.Draw.Event.CREATED, handleCreated);
      if (activeRef.current && drawControlRef.current) {
        map.removeControl(drawControlRef.current);
      }
      map.removeLayer(drawGroup);
      map.removeLayer(displayGroup);
      drawGroupRef.current = null;
      displayGroupRef.current = null;
      drawControlRef.current = null;
      activeRef.current = false;
    };
  }, [map]);

  useEffect(() => {
    const control = drawControlRef.current;
    if (!control || activeRef.current === active) return;
    activeRef.current = active;
    if (active) {
      map.addControl(control);
    } else {
      map.removeControl(control);
      drawGroupRef.current?.clearLayers();
    }
  }, [active, map]);

  useEffect(() => {
    const displayGroup = displayGroupRef.current;
    if (!displayGroup) return;
    displayGroup.clearLayers();
    if (!visible) return;

    areas.forEach((area, index) => {
      const color = AREA_COLORS[index % AREA_COLORS.length];
      if (area.boundary) {
        L.geoJSON(area.boundary, {
          style: { color, weight: 3, fillColor: color, fillOpacity: 0.14 },
        }).addTo(displayGroup);
      } else {
        L.circleMarker([area.latitude, area.longitude], {
          radius: 8,
          color: '#ffffff',
          weight: 2,
          fillColor: color,
          fillOpacity: 0.9,
        }).addTo(displayGroup);
      }
    });
  }, [areas, visible]);

  return null;
}
