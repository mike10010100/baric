import type * as maplibregl from 'maplibre-gl';
import { describe, expect, it } from 'vitest';
import {
  applyAirNowMonitorsToMap,
  applyAirQualityLabelsToMap,
  applySmokePlumesToMap,
} from '../src/map/airQualityOverlays';
import { setupOverlayLayers, type OverlayCustomLayers } from '../src/map/overlaySetup';
import { applyPrecipAccumOverlaysToMap } from '../src/map/precipAccumOverlays';
import { applyTropicalCyclonesToMap } from '../src/map/tropicalOverlays';
import { syncOverlaysAndVectors } from '../src/map/vectorOverlaySync';
import type { ResolvedTheme } from '../src/types/radar';
import { IMPERIAL_UNIT_PREFS } from '../src/utils/units';

interface CapturedLayer {
  id: string;
  type: string;
  source?: string;
  paint?: Record<string, unknown>;
  layout?: Record<string, unknown>;
}

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

function createCapturingMap(): {
  map: maplibregl.Map;
  sources: Set<string>;
  layers: Map<string, CapturedLayer>;
  mutations: Array<{ layerId: string; prop: string; value: unknown }>;
} {
  const sources = new Set<string>();
  const layers = new Map<string, CapturedLayer>();
  const images = new Set<string>();
  const mutations: Array<{ layerId: string; prop: string; value: unknown }> = [];

  const stub = {
    getStyle: () => ({
      layers: [...layers.values()].map((l) => ({ id: l.id, type: l.type })),
    }),
    getSource: (id: string) =>
      sources.has(id)
        ? {
            setData: () => {},
            tiles: [],
          }
        : undefined,
    addSource: (id: string) => {
      sources.add(id);
    },
    removeSource: (id: string) => {
      sources.delete(id);
    },
    getLayer: (id: string) => layers.get(id),
    addLayer: (layer: CapturedLayer) => {
      layers.set(layer.id, {
        id: layer.id,
        type: layer.type,
        source: layer.source,
        paint: layer.paint ? { ...layer.paint } : undefined,
        layout: layer.layout ? { ...layer.layout } : undefined,
      });
    },
    removeLayer: (id: string) => {
      layers.delete(id);
    },
    setPaintProperty: (layerId: string, prop: string, value: unknown) => {
      mutations.push({ layerId, prop, value });
      const l = layers.get(layerId);
      if (l) {
        l.paint = { ...l.paint, [prop]: value };
      }
    },
    setLayoutProperty: (layerId: string, prop: string, value: unknown) => {
      mutations.push({ layerId, prop, value });
      const l = layers.get(layerId);
      if (l) {
        l.layout = { ...l.layout, [prop]: value };
      }
    },
    hasImage: (id: string) => images.has(id),
    addImage: (id: string) => {
      images.add(id);
    },
  };

  return {
    map: stub as unknown as maplibregl.Map,
    sources,
    layers,
    mutations,
  };
}

function isZoomExpr(val: unknown): boolean {
  return Array.isArray(val) && val.length === 1 && val[0] === 'zoom';
}

function assertStrictlyIncreasingStops(stops: unknown[], path: string): void {
  let prev = -Infinity;
  for (const s of stops) {
    if (typeof s !== 'number' || !Number.isFinite(s)) {
      throw new Error(`${path}: stop must be finite number, got ${JSON.stringify(s)}`);
    }
    if (s <= prev) {
      throw new Error(`${path}: stops must be strictly increasing (${prev} -> ${s})`);
    }
    prev = s;
  }
}

/**
 * Validates MapLibre GL JS style expression invariants that TypeScript cannot check,
 * including the strict top-level camera-expression rule: `["zoom"]` may ONLY appear
 * as the direct input of a top-level `step` or `interpolate` expression (never nested
 * inside `case`, `match`, `coalesce`, or a second camera expression).
 */
function validateMapLibreExpression(
  expr: unknown,
  path: string,
  depth = 0,
  insideCameraOp = false,
): void {
  if (!Array.isArray(expr) || expr.length === 0) return;
  const op = expr[0];
  if (typeof op !== 'string') return;

  if (op === 'zoom') {
    throw new Error(
      `${path}: bare ["zoom"] expression is only valid as input to top-level step/interpolate`,
    );
  }

  if (op === 'step') {
    if (expr.length < 5 || expr.length % 2 === 0) {
      throw new Error(`${path}: step expression requires odd length >= 5 (got ${expr.length})`);
    }
    const input = expr[1];
    const usesZoom = isZoomExpr(input);
    if (usesZoom && (depth > 0 || insideCameraOp)) {
      throw new Error(
        `${path}: zoom-based "step" expression cannot be nested inside another expression (MapLibre runtime error)`,
      );
    }
    if (!usesZoom) validateMapLibreExpression(input, `${path}[1]`, depth + 1, insideCameraOp);
    const stops: unknown[] = [];
    validateMapLibreExpression(expr[2], `${path}[2]`, depth + 1, insideCameraOp || usesZoom);
    for (let i = 3; i < expr.length; i += 2) {
      stops.push(expr[i]);
      validateMapLibreExpression(
        expr[i + 1],
        `${path}[${i + 1}]`,
        depth + 1,
        insideCameraOp || usesZoom,
      );
    }
    assertStrictlyIncreasingStops(stops, path);
    return;
  }

  if (op === 'interpolate' || op === 'interpolate-hcl' || op === 'interpolate-lab') {
    if (expr.length < 7 || expr.length % 2 === 0) {
      throw new Error(`${path}: ${op} requires odd length >= 7 (got ${expr.length})`);
    }
    const input = expr[2];
    const usesZoom = isZoomExpr(input);
    if (usesZoom && (depth > 0 || insideCameraOp)) {
      throw new Error(
        `${path}: zoom-based "${op}" expression cannot be nested inside another expression (MapLibre runtime error)`,
      );
    }
    if (!usesZoom) validateMapLibreExpression(input, `${path}[2]`, depth + 1, insideCameraOp);
    const stops: unknown[] = [];
    for (let i = 3; i < expr.length; i += 2) {
      stops.push(expr[i]);
      validateMapLibreExpression(
        expr[i + 1],
        `${path}[${i + 1}]`,
        depth + 1,
        insideCameraOp || usesZoom,
      );
    }
    assertStrictlyIncreasingStops(stops, path);
    return;
  }

  if (op === 'case') {
    if (expr.length < 4 || expr.length % 2 !== 0) {
      throw new Error(`${path}: case expression requires even length >= 4 (got ${expr.length})`);
    }
  }

  for (let i = 1; i < expr.length; i++) {
    validateMapLibreExpression(expr[i], `${path}[${i}]`, depth + 1, insideCameraOp);
  }
}

describe('MapLibre style expression & layer registration invariants', () => {
  it('validator catches nested zoom-based step inside case (PR #83 regression guard)', () => {
    const brokenExpr = [
      'case',
      ['==', ['get', 'kind'], 'past'],
      ['step', ['zoom'], 2.4, 7, 3.0],
      ['step', ['zoom'], 3.2, 7, 4.2],
    ];
    expect(() => validateMapLibreExpression(brokenExpr, 'broken.circle-radius')).toThrow(
      /zoom-based "step" expression cannot be nested/,
    );

    const fixedExpr = [
      'step',
      ['zoom'],
      ['case', ['==', ['get', 'kind'], 'past'], 2.4, 3.2],
      7,
      ['case', ['==', ['get', 'kind'], 'past'], 3.0, 4.2],
    ];
    expect(() => validateMapLibreExpression(fixedExpr, 'fixed.circle-radius')).not.toThrow();
  });

  for (const theme of ['dark', 'light'] as ResolvedTheme[]) {
    it(`registers valid MapLibre sources & expressions across all overlay modules (${theme} theme)`, () => {
      const { map, sources, layers } = createCapturingMap();
      const customLayers: OverlayCustomLayers = {
        tempLayer: null,
        aqLayer: null,
        accumLayer: null,
        waveLayer: null,
        gpuSatLayer: null,
        gpuLayer: {
          id: 'baric-radar-gpu',
          type: 'custom',
          onAdd: () => {},
          render: () => {},
        } as unknown as OverlayCustomLayers['gpuLayer'],
        polarLayer: null,
        stormReliefLayer: null,
        stormColumnsLayer: null,
        volumetricLayer: null,
        windLayer: null,
      };

      setupOverlayLayers(map, undefined, customLayers, theme, IMPERIAL_UNIT_PREFS);
      applySmokePlumesToMap(map, EMPTY_FC, true, theme);
      applyAirNowMonitorsToMap(map, EMPTY_FC, true, theme);
      applyAirQualityLabelsToMap(map, EMPTY_FC, true, theme);
      applyPrecipAccumOverlaysToMap(map, 'qpe24', EMPTY_FC, theme);
      applyPrecipAccumOverlaysToMap(map, 'qpe72', EMPTY_FC, theme);
      applyPrecipAccumOverlaysToMap(map, 'snow', EMPTY_FC, theme);
      applyTropicalCyclonesToMap(map, null, true, theme);
      syncOverlaysAndVectors(map, undefined, {
        theme,
        proMode: true,
        overlays: {
          satellite: 'off',
          nwsAlerts: true,
          spcOutlook: true,
          stormReports: true,
          stormTracks: true,
          lightning: true,
          radarDomes: true,
          rangeRings: true,
        },
        stations: [],
        selectedStation: null,
        alertsGeoJson: EMPTY_FC,
        spcGeoJson: EMPTY_FC,
        lsrGeoJson: EMPTY_FC,
        stormTracksBundle: null,
        selectedStormCellId: null,
        lightningBucket: 1,
        glmProtocolReady: true,
        selectedPin: null,
        userLocation: null,
        measureMode: false,
        measurePoints: [],
        measurePreview: null,
        units: IMPERIAL_UNIT_PREFS,
        rhiMode: false,
        rhiPoints: [],
        rhiPreview: null,
        rhiBaseline: null,
        rhiHoverCoord: null,
      });

      expect(layers.size).toBeGreaterThanOrEqual(35);

      const missingSources: string[] = [];
      for (const layer of layers.values()) {
        if (layer.source && !sources.has(layer.source)) {
          missingSources.push(`${layer.id} -> ${layer.source}`);
        }
        for (const [prop, val] of Object.entries(layer.paint ?? {})) {
          validateMapLibreExpression(val, `${layer.id}.paint.${prop}`);
        }
        for (const [prop, val] of Object.entries(layer.layout ?? {})) {
          validateMapLibreExpression(val, `${layer.id}.layout.${prop}`);
        }
      }
      expect(missingSources).toEqual([]);
    });
  }
});
