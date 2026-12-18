import L from 'leaflet';
import { useEffect } from 'react';
import { useMap } from 'react-leaflet';
import 'leaflet.heat/dist/leaflet-heat.js';

interface HeatmapLayerProps {
  points: [number, number, number][];
}

declare module 'leaflet' {
  function heatLayer(
    latlngs: (L.LatLng | [number, number, number])[],
    options?: any
  ): L.Layer;
}

export default function HeatmapLayer({ points }: HeatmapLayerProps) {
  const map = useMap();

  useEffect(() => {
    if (!map || !points.length) return;

    if (typeof L.heatLayer !== 'function') {
      console.error('L.heatLayer is not a function. Check if leaflet.heat is correctly loaded.');
      return;
    }

    const heat = L.heatLayer(points, {
      radius: 50,
      blur: 30,
      maxZoom: 17,
      minOpacity: 0.5,
      gradient: {
        0.1: '#00ffff',
        0.3: '#00ff00',
        0.5: '#ffff00',
        0.7: '#ff8c00',
        0.85: '#ff0000',
        1.0: '#8b0000'
      }
    }).addTo(map);

    return () => {
      map.removeLayer(heat);
    };
  }, [map, points]);

  return null;
}
