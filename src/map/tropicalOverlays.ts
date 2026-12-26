import type * as maplibregl from 'maplibre-gl';
import type { ResolvedTheme, TropicalCategory, TropicalCyclonesBundle } from '../types/radar';
import {
  PIN_RING,
  TROPICAL_CONES_FILL,
  TROPICAL_CONES_LINE,
  TROPICAL_CONES_SOURCE,
  TROPICAL_EYES_LABEL,
  TROPICAL_EYES_SOURCE,
  TROPICAL_EYES_SYMBOL,
  TROPICAL_OUTLOOK_FILL,
  TROPICAL_OUTLOOK_LINE,
  TROPICAL_OUTLOOK_SOURCE,
  TROPICAL_TRACKS_CASING,
  TROPICAL_TRACKS_LINE,
  TROPICAL_TRACKS_SOURCE,
  TROPICAL_WATCHES_LINE,
  TROPICAL_WATCHES_SOURCE,
  TROPICAL_WIND_FILL,
  TROPICAL_WIND_SOURCE,
} from './radarMapConstants';

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

const TC_SPRITE_SPECS: Array<{ cat: TropicalCategory; color: string; filled: boolean }> = [
  { cat: 'TD', color: '#38bdf8', filled: false },
  { cat: 'TS', color: '#22c55e', filled: false },
  { cat: 'C1', color: '#eab308', filled: true },
  { cat: 'C2', color: '#f97316', filled: true },
  { cat: 'C3', color: '#ef4444', filled: true },
  { cat: 'C4', color: '#ec4899', filled: true },
  { cat: 'C5', color: '#a855f7', filled: true },
  { cat: 'INVEST', color: '#facc15', filled: false },
];

function drawCycloneSpiralCanvas(color: string, filled: boolean): ImageData | null {
  const size = 48;
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  if (typeof OffscreenCanvas !== 'undefined') {
    ctx = new OffscreenCanvas(size, size).getContext('2d');
  } else if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    ctx = c.getContext('2d');
  }
  if (!ctx) return null;

  ctx.clearRect(0, 0, size, size);
  const cx = 24;
  const cy = 24;

  // High-contrast dark backdrop ring so spiral pops over light and dark maps
  ctx.beginPath();
  ctx.arc(cx, cy, 18, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(6, 13, 26, 0.72)';
  ctx.fill();

  // Two opposing meteorological cyclone spiral arms
  ctx.strokeStyle = color;
  ctx.lineWidth = 4.2;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(cx + 3, cy - 3, 12, Math.PI * 0.95, Math.PI * 1.78);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx - 3, cy + 3, 12, -Math.PI * 0.05, Math.PI * 0.78);
  ctx.stroke();

  // Center eye ring (filled for Hurricane Cat 1-5, hollow for TS/TD)
  ctx.beginPath();
  ctx.arc(cx, cy, 7.2, 0, Math.PI * 2);
  if (filled) {
    ctx.fillStyle = color;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, 2.7, 0, Math.PI * 2);
    ctx.fillStyle = '#060d1a';
    ctx.fill();
  } else {
    ctx.lineWidth = 3.2;
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  return ctx.getImageData(0, 0, size, size);
}

function registerTropicalSprites(map: maplibregl.Map): void {
  for (const spec of TC_SPRITE_SPECS) {
    const id = `baric-tc-${spec.cat}`;
    if (map.hasImage(id)) continue;
    const img = drawCycloneSpiralCanvas(spec.color, spec.filled);
    if (img) map.addImage(id, img, { pixelRatio: 2 });
  }
}

function ensurePolygonLayers(map: maplibregl.Map, beforeId: string | undefined, isDark: boolean) {
  if (!map.getSource(TROPICAL_OUTLOOK_SOURCE)) {
    map.addSource(TROPICAL_OUTLOOK_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(
      {
        id: TROPICAL_OUTLOOK_FILL,
        type: 'fill',
        source: TROPICAL_OUTLOOK_SOURCE,
        layout: { visibility: 'none' },
        paint: { 'fill-color': ['coalesce', ['get', 'color'], '#eab308'], 'fill-opacity': 0.18 },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: TROPICAL_OUTLOOK_LINE,
        type: 'line',
        source: TROPICAL_OUTLOOK_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#eab308'],
          'line-width': 1.8,
          'line-dasharray': [3, 2],
        },
      },
      beforeId,
    );
  }

  if (!map.getSource(TROPICAL_WIND_SOURCE)) {
    map.addSource(TROPICAL_WIND_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(
      {
        id: TROPICAL_WIND_FILL,
        type: 'fill',
        source: TROPICAL_WIND_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'fill-color': ['coalesce', ['get', 'color'], '#f97316'],
          'fill-opacity': ['coalesce', ['get', 'opacity'], 0.2],
        },
      },
      beforeId,
    );
  }

  if (!map.getSource(TROPICAL_CONES_SOURCE)) {
    map.addSource(TROPICAL_CONES_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(
      {
        id: TROPICAL_CONES_FILL,
        type: 'fill',
        source: TROPICAL_CONES_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'fill-color': isDark ? '#f8fafc' : '#0f172a',
          'fill-opacity': isDark ? 0.16 : 0.12,
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: TROPICAL_CONES_LINE,
        type: 'line',
        source: TROPICAL_CONES_SOURCE,
        layout: { visibility: 'none' },
        paint: {
          'line-color': isDark ? 'rgba(248, 250, 252, 0.85)' : 'rgba(15, 23, 42, 0.78)',
          'line-width': 1.8,
          'line-dasharray': [4, 2.5],
        },
      },
      beforeId,
    );
  }
}

function ensureTrackAndEyeLayers(
  map: maplibregl.Map,
  beforeId: string | undefined,
  isDark: boolean,
) {
  if (!map.getSource(TROPICAL_WATCHES_SOURCE)) {
    map.addSource(TROPICAL_WATCHES_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(
      {
        id: TROPICAL_WATCHES_LINE,
        type: 'line',
        source: TROPICAL_WATCHES_SOURCE,
        layout: { visibility: 'none', 'line-cap': 'round' },
        paint: { 'line-color': ['coalesce', ['get', 'color'], '#ef4444'], 'line-width': 4.5 },
      },
      beforeId,
    );
  }

  if (!map.getSource(TROPICAL_TRACKS_SOURCE)) {
    map.addSource(TROPICAL_TRACKS_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(
      {
        id: TROPICAL_TRACKS_CASING,
        type: 'line',
        source: TROPICAL_TRACKS_SOURCE,
        layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': isDark ? 'rgba(6, 13, 26, 0.9)' : 'rgba(255, 255, 255, 0.92)',
          'line-width': 4.5,
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: TROPICAL_TRACKS_LINE,
        type: 'line',
        source: TROPICAL_TRACKS_SOURCE,
        layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['coalesce', ['get', 'color'], '#f97316'], 'line-width': 2.5 },
      },
      beforeId,
    );
  }

  if (!map.getSource(TROPICAL_EYES_SOURCE)) {
    map.addSource(TROPICAL_EYES_SOURCE, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(
      {
        id: TROPICAL_EYES_SYMBOL,
        type: 'symbol',
        source: TROPICAL_EYES_SOURCE,
        layout: {
          visibility: 'none',
          'icon-image': ['get', 'icon'],
          'icon-size': 1.15,
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
        },
      },
      beforeId,
    );
    map.addLayer(
      {
        id: TROPICAL_EYES_LABEL,
        type: 'symbol',
        source: TROPICAL_EYES_SOURCE,
        layout: {
          visibility: 'none',
          'text-field': ['get', 'label'],
          'text-font': ['Noto Sans Bold'],
          'text-size': 11.5,
          'text-offset': [0, 1.85],
          'text-anchor': 'top',
          'text-allow-overlap': true,
        },
        paint: {
          'text-color': isDark ? '#f8fafc' : '#0f172a',
          'text-halo-color': isDark ? 'rgba(6, 13, 26, 0.94)' : 'rgba(255, 255, 255, 0.96)',
          'text-halo-width': 2.2,
        },
      },
      beforeId,
    );
  }
}

const ALL_TROPICAL_LAYERS = [
  TROPICAL_OUTLOOK_FILL,
  TROPICAL_OUTLOOK_LINE,
  TROPICAL_WIND_FILL,
  TROPICAL_CONES_FILL,
  TROPICAL_CONES_LINE,
  TROPICAL_WATCHES_LINE,
  TROPICAL_TRACKS_CASING,
  TROPICAL_TRACKS_LINE,
  TROPICAL_EYES_SYMBOL,
  TROPICAL_EYES_LABEL,
];

function setSourceDataSafe(
  map: maplibregl.Map,
  sourceId: string,
  data: GeoJSON.FeatureCollection,
): void {
  const src = map.getSource<maplibregl.GeoJSONSource>(sourceId);
  if (src) void src.setData(data);
}

export function applyTropicalCyclonesToMap(
  map: maplibregl.Map,
  bundle: TropicalCyclonesBundle | null,
  visible: boolean,
  theme: ResolvedTheme,
): void {
  if (visible) {
    registerTropicalSprites(map);
    const beforeId = map.getLayer(PIN_RING) ? PIN_RING : undefined;
    const isDark = theme === 'dark';
    ensurePolygonLayers(map, beforeId, isDark);
    ensureTrackAndEyeLayers(map, beforeId, isDark);
  }

  const active = visible ? bundle : null;
  const datasets: Array<[string, GeoJSON.FeatureCollection]> = [
    [TROPICAL_OUTLOOK_SOURCE, active?.outlooksGeoJson ?? EMPTY_FC],
    [TROPICAL_WIND_SOURCE, active?.windRadiiGeoJson ?? EMPTY_FC],
    [TROPICAL_CONES_SOURCE, active?.conesGeoJson ?? EMPTY_FC],
    [TROPICAL_WATCHES_SOURCE, active?.watchesGeoJson ?? EMPTY_FC],
    [TROPICAL_TRACKS_SOURCE, active?.tracksGeoJson ?? EMPTY_FC],
    [TROPICAL_EYES_SOURCE, active?.eyesGeoJson ?? EMPTY_FC],
  ];
  for (const [srcId, data] of datasets) setSourceDataSafe(map, srcId, data);

  const vis = active ? 'visible' : 'none';
  for (const id of ALL_TROPICAL_LAYERS) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis);
  }
}
