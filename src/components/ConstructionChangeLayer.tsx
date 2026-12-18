import L from 'leaflet';
import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';

interface ConstructionChangeLayerProps {
  changeGeoJSON: GeoJSON.FeatureCollection | null;
}

export default function ConstructionChangeLayer({ changeGeoJSON }: ConstructionChangeLayerProps) {
  const map = useMap();
  const layerRef = useRef<L.GeoJSON | null>(null);

  useEffect(() => {
    if (!map) return;

    if (layerRef.current) {
      map.removeLayer(layerRef.current);
      layerRef.current = null;
    }

    if (!changeGeoJSON || changeGeoJSON.features.length === 0) return;

    const maxArea = Math.max(
      ...changeGeoJSON.features.map((f) => f.properties?.area_m2 ?? 0),
      1
    );

    const layer = L.geoJSON(changeGeoJSON, {
      style: (feature) => {
        const area = feature?.properties?.area_m2 ?? 0;
        const intensity = Math.min(area / maxArea, 1);
        return {
          color: '#f97316',
          weight: 1.5,
          fillColor: '#f97316',
          fillOpacity: 0.25 + intensity * 0.45,
        };
      },
      onEachFeature: (feature, l) => {
        const area = feature.properties?.area_m2;
        if (area != null) {
          l.bindTooltip(`New built-up area: ~${Math.round(area).toLocaleString()} m²`, {
            sticky: true,
            className: 'construction-tooltip',
          });
        }
      },
    }).addTo(map);

    layerRef.current = layer;

    return () => {
      if (layerRef.current) {
        map.removeLayer(layerRef.current);
        layerRef.current = null;
      }
    };
  }, [map, changeGeoJSON]);

  return null;
}
