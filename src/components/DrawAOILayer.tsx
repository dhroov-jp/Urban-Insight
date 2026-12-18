import L from 'leaflet';
import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';
import 'leaflet-draw';
import 'leaflet-draw/dist/leaflet.draw.css';

interface DrawAOILayerProps {
  active: boolean;
  onAOIChange: (geojson: GeoJSON.Polygon | null) => void;
}

export default function DrawAOILayer({ active, onAOIChange }: DrawAOILayerProps) {
  const map = useMap();
  const drawnItemsRef = useRef<L.FeatureGroup | null>(null);
  const drawControlRef = useRef<L.Control.Draw | null>(null);

  useEffect(() => {
    if (!map) return;

    const drawnItems = new L.FeatureGroup();
    map.addLayer(drawnItems);
    drawnItemsRef.current = drawnItems;

    const drawControl = new L.Control.Draw({
      position: 'bottomright',
      draw: {
        polygon: {
          allowIntersection: false,
          showArea: false,
          shapeOptions: { color: '#10b981', weight: 2, fillOpacity: 0.1 },
        },
        rectangle: {
          showArea: false,
          shapeOptions: { color: '#10b981', weight: 2, fillOpacity: 0.1 },
        },
        circle: false,
        circlemarker: false,
        marker: false,
        polyline: false,
      },
      edit: {
        featureGroup: drawnItems,
        remove: true,
      },
    });
    drawControlRef.current = drawControl;

    const emitAOI = () => {
      const layers = drawnItems.getLayers();
      if (layers.length === 0) {
        onAOIChange(null);
        return;
      }
      const layer = layers[layers.length - 1] as L.Polygon;
      const geojson = layer.toGeoJSON().geometry as GeoJSON.Polygon;
      onAOIChange(geojson);
    };

    const handleCreated = (e: any) => {
      drawnItems.clearLayers();
      drawnItems.addLayer(e.layer);
      emitAOI();
    };
    const handleEdited = () => emitAOI();
    const handleDeleted = () => emitAOI();

    map.on(L.Draw.Event.CREATED, handleCreated);
    map.on(L.Draw.Event.EDITED, handleEdited);
    map.on(L.Draw.Event.DELETED, handleDeleted);

    return () => {
      map.off(L.Draw.Event.CREATED, handleCreated);
      map.off(L.Draw.Event.EDITED, handleEdited);
      map.off(L.Draw.Event.DELETED, handleDeleted);
      map.removeLayer(drawnItems);
      drawnItemsRef.current = null;
      drawControlRef.current = null;
    };
  }, [map]);

  useEffect(() => {
    if (!map || !drawControlRef.current) return;
    if (active) {
      map.addControl(drawControlRef.current);
      try {
        const container = (drawControlRef.current as any)?._container as HTMLElement | undefined;
        if (container) {
          container.style.bottom = '72px';
        }
      } catch (e) {
      }
    } else {
      map.removeControl(drawControlRef.current);
      drawnItemsRef.current?.clearLayers();
      onAOIChange(null);
    }
  }, [active, map]);

  return null;
}
