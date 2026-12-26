import { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import { X } from 'lucide-react';
import { buildGradientCss, getMomentColorSpec } from '../data/palettes';
import { PolarRadarLayer, type PolarSweepRef } from '../nexrad/PolarRadarLayer';
import { resolveRawMoment, selectSweepForMoment } from '../nexrad/level2Parser';
import {
  applyStormRelativeVelocity,
  buildRangeRingsGeoJson,
  samplePolarTilt,
} from '../nexrad/polarMath';
import type { Level2ScanRef } from '../nexrad/s3Client';
import { findRadarAnchorLayer, loadBasemapStyle } from '../map/basemap';
import { apply3DWorldState } from '../map/terrain3d';
import { buildGeodesicLine } from '../utils/geoMeasure';
import type {
  BasemapStyle,
  CrossSectionBaseline,
  CursorTelemetry,
  Level2Volume,
  MeasurePoint,
  PaletteId,
  RadarStation,
  ResolvedTheme,
  SingleSiteProduct,
  StormMotionVector,
} from '../types/radar';

export interface DualPaneCamera {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

export interface DualPaneSyncBus {
  syncFromPrimary: ((cam: DualPaneCamera) => void) | null;
  syncFromSecondary: ((cam: DualPaneCamera) => void) | null;
  syncPolarPlayhead: ((playhead: number) => void) | null;
  setPrimaryMirrorCoord: ((pt: MeasurePoint | null) => void) | null;
  setSecondaryMirrorCoord: ((pt: MeasurePoint | null) => void) | null;
  lock: 'primary' | 'secondary' | null;
}

export function createDualPaneSyncBus(): DualPaneSyncBus {
  return {
    syncFromPrimary: null,
    syncFromSecondary: null,
    syncPolarPlayhead: null,
    setPrimaryMirrorCoord: null,
    setSecondaryMirrorCoord: null,
    lock: null,
  };
}

interface SplitRadarPaneProps {
  theme: ResolvedTheme;
  basemap: BasemapStyle;
  initialCenter: [number, number];
  initialZoom: number;
  initialBearing?: number;
  initialPitch?: number;
  view3D: boolean;
  terrainExaggeration: number;
  buildings3D: boolean;
  station: RadarStation;
  level2Volume: Level2Volume | null;
  level2Scans: Level2ScanRef[];
  level2Volumes: Record<string, Level2Volume>;
  level2ActiveIndex: number;
  isPlaying: boolean;
  liquidFlow: boolean;
  primaryMoment: SingleSiteProduct;
  secondaryMoment: SingleSiteProduct;
  onChangeSecondaryMoment: (m: SingleSiteProduct) => void;
  onCloseSplit: () => void;
  selectedElevationDeg: number;
  stormMotion: StormMotionVector;
  palette: PaletteId;
  radarOpacity: number;
  smoothRadar: boolean;
  showRangeRings: boolean;
  rhiMode: boolean;
  rhiPoints: MeasurePoint[];
  rhiBaseline: CrossSectionBaseline | null;
  rhiHoverCoord: MeasurePoint | null;
  onRhiClick: (pt: MeasurePoint) => void;
  onTelemetryChange: (telemetry: CursorTelemetry | null) => void;
  syncBus: DualPaneSyncBus;
}

const SPLIT_MOMENTS: SingleSiteProduct[] = ['REF', 'VEL', 'SRV', 'RHO', 'ZDR', 'SW', 'PHI'];
const RINGS_SOURCE = 'baric-split-rings-src';
const RINGS_LINE = 'baric-split-rings-line';
const STATION_SOURCE = 'baric-split-station-src';
const STATION_DOT = 'baric-split-station-dot';
const RHI_LINE_SOURCE = 'baric-split-rhi-line-src';
const RHI_LINE_CASING = 'baric-split-rhi-line-casing';
const RHI_LINE_LAYER = 'baric-split-rhi-line';
const RHI_PTS_SOURCE = 'baric-split-rhi-pts-src';
const RHI_PTS_LAYER = 'baric-split-rhi-pts';
const RHI_HOVER_SOURCE = 'baric-split-rhi-hover-src';
const RHI_HOVER_LAYER = 'baric-split-rhi-hover';

const MS_TO_KT = 1.94384;

function momentUnit(m: SingleSiteProduct): string {
  switch (m) {
    case 'REF':
      return 'dBZ';
    case 'VEL':
    case 'SRV':
      return 'kt';
    case 'RHO':
      return 'ρhv';
    case 'ZDR':
      return 'dB';
    case 'SW':
      return 'm/s';
    case 'PHI':
      return '°';
  }
}

function resolveSweep(
  vol: Level2Volume | null | undefined,
  elevDeg: number,
  moment: SingleSiteProduct,
): PolarSweepRef | null {
  if (!vol) return null;
  const rawMoment = resolveRawMoment(moment);
  const tilt = selectSweepForMoment(vol, elevDeg, moment);
  const slice = tilt?.moments[rawMoment];
  if (!tilt || !slice) return null;
  return { scanKey: vol.scanKey, tilt, slice };
}

function renderSplitPolar(
  polar: PolarRadarLayer,
  props: SplitRadarPaneProps,
  playhead: number,
): void {
  const {
    station,
    level2Volume,
    level2Scans,
    level2Volumes,
    secondaryMoment,
    selectedElevationDeg,
    stormMotion,
    palette,
    radarOpacity,
    smoothRadar,
    liquidFlow,
    isPlaying,
  } = props;

  const idxA = Math.max(0, Math.min(level2Scans.length - 1, Math.floor(playhead)));
  const frac = Math.max(0, Math.min(1, playhead - idxA));
  const scanA = level2Scans[idxA];
  const volA = (scanA ? level2Volumes[scanA.key] : null) ?? level2Volume;
  const sweepA = resolveSweep(volA, selectedElevationDeg, secondaryMoment);
  if (!sweepA) {
    polar.setLoopFrame(null);
    return;
  }

  let sweepB: PolarSweepRef | null = null;
  let mix = 0;
  if (isPlaying && liquidFlow && frac > 0.001 && idxA + 1 < level2Scans.length) {
    const scanB = level2Scans[idxA + 1];
    const volB = scanB ? level2Volumes[scanB.key] : null;
    sweepB = resolveSweep(volB, selectedElevationDeg, secondaryMoment);
    if (sweepB) mix = frac;
  }

  polar.setLoopFrame({
    stationId: station.id,
    stationLat: station.lat,
    stationLon: station.lon,
    moment: secondaryMoment,
    stormMotion,
    sweepA,
    sweepB,
    mix,
    palette,
    opacity: radarOpacity,
    smooth: smoothRadar,
  });
}

function sampleMomentDisplay(
  station: RadarStation,
  vol: Level2Volume,
  elevDeg: number,
  moment: SingleSiteProduct,
  stormMotion: StormMotionVector,
  lat: number,
  lon: number,
) {
  const rawMoment = resolveRawMoment(moment);
  const tilt = selectSweepForMoment(vol, elevDeg, moment);
  const slice = tilt?.moments[rawMoment];
  if (!tilt || !slice) return null;
  const sample = samplePolarTilt(
    station.lat,
    station.lon,
    station.elevationM,
    tilt,
    slice,
    lat,
    lon,
  );
  if (!sample) return null;
  let val = sample.value;
  if (val !== null) {
    if (moment === 'SRV') {
      val = applyStormRelativeVelocity(val, sample.azimuthDeg, stormMotion) * MS_TO_KT;
    } else if (moment === 'VEL') {
      val = val * MS_TO_KT;
    }
  }
  return {
    ...sample,
    displayVal: val,
    elevationDeg: tilt.elevationDeg,
    unit: momentUnit(moment),
  };
}

export function SplitRadarPane(props: SplitRadarPaneProps) {
  const {
    theme,
    basemap,
    initialCenter,
    initialZoom,
    initialBearing = 0,
    initialPitch = 0,
    view3D,
    terrainExaggeration,
    buildings3D,
    station,
    level2Volume,
    level2Scans,
    level2Volumes,
    level2ActiveIndex,
    isPlaying,
    liquidFlow,
    secondaryMoment,
    onChangeSecondaryMoment,
    onCloseSplit,
    selectedElevationDeg,
    stormMotion,
    palette,
    radarOpacity,
    smoothRadar,
    showRangeRings,
    rhiMode,
    rhiPoints,
    rhiBaseline,
    rhiHoverCoord,
    syncBus,
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const crosshairRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const polarRef = useRef<PolarRadarLayer | null>(null);
  const anchorLayerRef = useRef<string | undefined>(undefined);
  const styleReadyRef = useRef(false);
  const latestRef = useRef(props);
  latestRef.current = props;

  // 1. Initialize secondary MapLibre viewport + bidirectional camera sync + mirrored crosshair
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container,
        style: {
          version: 8,
          sources: {},
          layers: [
            {
              id: 'background',
              type: 'background',
              paint: { 'background-color': theme === 'dark' ? '#060d1a' : '#f4f7fb' },
            },
          ],
        },
        center: initialCenter,
        zoom: initialZoom,
        bearing: initialBearing,
        pitch: view3D ? initialPitch : 0,
        minZoom: 1.6,
        maxZoom: 15,
        maxPitch: view3D ? 75 : 0,
        pitchWithRotate: true,
        attributionControl: false,
      });
    } catch {
      return;
    }

    if (!view3D) {
      map.touchPitch.disable();
    }

    const polar = new PolarRadarLayer('baric-polar-l2-split');
    polarRef.current = polar;
    mapRef.current = map;

    const ro = new ResizeObserver(() => {
      map.resize();
    });
    ro.observe(container);

    // Camera sync: Primary -> Secondary
    syncBus.syncFromPrimary = (cam) => {
      if (!mapRef.current) return;
      mapRef.current.jumpTo({
        center: cam.center,
        zoom: cam.zoom,
        bearing: cam.bearing,
        pitch: cam.pitch,
      });
    };

    // Camera sync: Secondary -> Primary
    map.on('move', () => {
      if (syncBus.lock === 'primary') return;
      syncBus.lock = 'secondary';
      try {
        const c = map.getCenter();
        syncBus.syncFromSecondary?.({
          center: [c.lng, c.lat],
          zoom: map.getZoom(),
          bearing: map.getBearing(),
          pitch: map.getPitch(),
        });
      } finally {
        syncBus.lock = null;
      }
    });

    // 60 FPS lockstep polar loop playhead tick from Primary
    syncBus.syncPolarPlayhead = (playhead) => {
      if (!styleReadyRef.current || !polarRef.current) return;
      renderSplitPolar(polarRef.current, latestRef.current, playhead);
    };

    // Mirrored crosshair reticle when user hovers over Primary pane
    syncBus.setSecondaryMirrorCoord = (pt) => {
      const el = crosshairRef.current;
      if (!el || !mapRef.current) return;
      if (!pt) {
        el.style.opacity = '0';
        return;
      }
      const projected = mapRef.current.project([pt.lon, pt.lat]);
      el.style.transform = `translate(${projected.x.toFixed(1)}px, ${projected.y.toFixed(1)}px)`;
      el.style.opacity = '1';
    };

    // Click to place RHI cross-section points on Pane 2 as well (only while picking endpoints)
    map.on('click', (e) => {
      const cur = latestRef.current;
      if (cur.rhiMode && !cur.rhiBaseline) {
        cur.onRhiClick({ lat: e.lngLat.lat, lon: e.lngLat.lng });
      }
    });

    // Hover over Pane 2: mirror crosshair onto Pane 1 + report dual-moment telemetry
    let lastTs = 0;
    map.on('mousemove', (e) => {
      const cur = latestRef.current;
      const lat = e.lngLat.lat;
      const lon = e.lngLat.lng;
      syncBus.setPrimaryMirrorCoord?.({ lat, lon });

      const now = performance.now();
      if (now - lastTs < 40) return;
      lastTs = now;

      if (!cur.level2Volume) return;
      const p1 = sampleMomentDisplay(
        cur.station,
        cur.level2Volume,
        cur.selectedElevationDeg,
        cur.primaryMoment,
        cur.stormMotion,
        lat,
        lon,
      );
      const p2 = sampleMomentDisplay(
        cur.station,
        cur.level2Volume,
        cur.selectedElevationDeg,
        cur.secondaryMoment,
        cur.stormMotion,
        lat,
        lon,
      );
      const refSample = p1 ?? p2;
      if (!refSample) return;

      cur.onTelemetryChange({
        lat,
        lon,
        stationId: cur.station.id,
        rangeKm: refSample.rangeKm,
        azimuthDeg: refSample.azimuthDeg,
        beamHeightFt: refSample.beamHeightFt,
        beamHeightM: refSample.beamHeightM,
        moment: cur.primaryMoment,
        value: p1?.displayVal ?? null,
        unit: p1?.unit ?? momentUnit(cur.primaryMoment),
        elevationDeg: refSample.elevationDeg,
        secondaryMoment: cur.secondaryMoment,
        secondaryValue: p2?.displayVal ?? null,
        secondaryUnit: p2?.unit ?? momentUnit(cur.secondaryMoment),
      });
    });

    map.on('mouseout', () => {
      syncBus.setPrimaryMirrorCoord?.(null);
      latestRef.current.onTelemetryChange(null);
    });

    return () => {
      ro.disconnect();
      syncBus.syncFromPrimary = null;
      syncBus.syncPolarPlayhead = null;
      syncBus.setSecondaryMirrorCoord = null;
      syncBus.setPrimaryMirrorCoord?.(null);
      styleReadyRef.current = false;
      map.remove();
      mapRef.current = null;
      polarRef.current = null;
    };
  }, [syncBus]);

  // 2. Load OpenFreeMap vector basemap on theme change
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    let cancelled = false;
    let activeStyleListener: (() => void) | null = null;
    styleReadyRef.current = false;

    loadBasemapStyle(theme, basemap)
      .then((style) => {
        if (cancelled || !mapRef.current) return;
        const anchor = findRadarAnchorLayer(style);
        anchorLayerRef.current = anchor;
        let mounted = false;

        const onStyleReady = () => {
          if (mounted || cancelled || !mapRef.current || !polarRef.current) return;
          mounted = true;
          styleReadyRef.current = true;

          if (!map.getLayer(polarRef.current.id)) {
            map.addLayer(polarRef.current, anchor);
          }

          apply3DWorldState(map, {
            enabled: latestRef.current.view3D,
            theme: latestRef.current.theme,
            basemap: latestRef.current.basemap,
            exaggeration: latestRef.current.terrainExaggeration,
            buildings3D: latestRef.current.buildings3D,
            anchorLayerId: anchor,
          });

          const emptyFc: GeoJSON.FeatureCollection = {
            type: 'FeatureCollection',
            features: [],
          };

          if (!map.getSource(RINGS_SOURCE)) {
            map.addSource(RINGS_SOURCE, { type: 'geojson', data: emptyFc });
            map.addLayer(
              {
                id: RINGS_LINE,
                type: 'line',
                source: RINGS_SOURCE,
                paint: {
                  'line-color':
                    theme === 'dark'
                      ? 'rgba(56, 189, 248, 0.32)'
                      : 'rgba(2, 132, 199, 0.35)',
                  'line-width': 1,
                  'line-dasharray': [3, 3],
                },
              },
              anchor,
            );
          }

          if (!map.getSource(STATION_SOURCE)) {
            map.addSource(STATION_SOURCE, { type: 'geojson', data: emptyFc });
            map.addLayer({
              id: STATION_DOT,
              type: 'circle',
              source: STATION_SOURCE,
              paint: {
                'circle-radius': 5.5,
                'circle-color': '#e0f2fe',
                'circle-stroke-color': '#060a12',
                'circle-stroke-width': 1.6,
              },
            });
          }

          if (!map.getSource(RHI_LINE_SOURCE)) {
            map.addSource(RHI_LINE_SOURCE, { type: 'geojson', data: emptyFc });
            map.addLayer({
              id: RHI_LINE_CASING,
              type: 'line',
              source: RHI_LINE_SOURCE,
              layout: { 'line-cap': 'round', 'line-join': 'round' },
              paint: {
                'line-color':
                  theme === 'dark'
                    ? 'rgba(6, 13, 26, 0.9)'
                    : 'rgba(255, 255, 255, 0.92)',
                'line-width': 5,
              },
            });
            map.addLayer({
              id: RHI_LINE_LAYER,
              type: 'line',
              source: RHI_LINE_SOURCE,
              layout: { 'line-cap': 'round', 'line-join': 'round' },
              paint: {
                'line-color': '#f59e0b',
                'line-width': 2.5,
                'line-dasharray': [2.5, 2],
              },
            });
          }

          if (!map.getSource(RHI_PTS_SOURCE)) {
            map.addSource(RHI_PTS_SOURCE, { type: 'geojson', data: emptyFc });
            map.addLayer({
              id: RHI_PTS_LAYER,
              type: 'circle',
              source: RHI_PTS_SOURCE,
              paint: {
                'circle-radius': 5.5,
                'circle-color': '#f59e0b',
                'circle-stroke-color': '#060d1a',
                'circle-stroke-width': 2,
              },
            });
          }

          if (!map.getSource(RHI_HOVER_SOURCE)) {
            map.addSource(RHI_HOVER_SOURCE, { type: 'geojson', data: emptyFc });
            map.addLayer({
              id: RHI_HOVER_LAYER,
              type: 'circle',
              source: RHI_HOVER_SOURCE,
              paint: {
                'circle-radius': 5,
                'circle-color': '#38bdf8',
                'circle-stroke-color': '#ffffff',
                'circle-stroke-width': 2,
              },
            });
          }

          syncSecondaryOverlays(map, latestRef.current);
          renderSplitPolar(
            polarRef.current,
            latestRef.current,
            latestRef.current.level2ActiveIndex,
          );
        };

        activeStyleListener = onStyleReady;
        map.once('style.load', onStyleReady);
        map.setStyle(style);
        if (map.isStyleLoaded()) onStyleReady();
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (activeStyleListener && mapRef.current) {
        mapRef.current.off('style.load', activeStyleListener);
      }
    };
  }, [theme, basemap]);

  // 2b. Synchronize Globe, 3D Terrain, Buildings & Pitch limits with Primary pane
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.setMaxPitch(view3D ? 75 : 0);
    if (view3D) {
      map.touchPitch.enable();
    } else {
      map.touchPitch.disable();
    }
    if (styleReadyRef.current) {
      apply3DWorldState(map, {
        enabled: view3D,
        theme,
        basemap,
        exaggeration: terrainExaggeration,
        buildings3D,
        anchorLayerId: anchorLayerRef.current,
      });
    }
  }, [view3D, theme, basemap, terrainExaggeration, buildings3D]);

  // 3. Synchronize polar sweep, moment, SRV storm motion, palette, opacity, and rings
  useEffect(() => {
    const map = mapRef.current;
    const polar = polarRef.current;
    if (!map || !polar || !styleReadyRef.current) return;
    renderSplitPolar(polar, latestRef.current, level2ActiveIndex);
    syncSecondaryOverlays(map, latestRef.current);
  }, [
    station,
    level2Volume,
    level2Scans,
    level2Volumes,
    level2ActiveIndex,
    isPlaying,
    liquidFlow,
    secondaryMoment,
    selectedElevationDeg,
    stormMotion,
    palette,
    radarOpacity,
    smoothRadar,
    showRangeRings,
    rhiMode,
    rhiPoints,
    rhiBaseline,
    rhiHoverCoord,
  ]);

  // Keep cursor crosshair synced when picking RHI endpoints
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.getCanvas().style.cursor = rhiMode && !rhiBaseline ? 'crosshair' : '';
  }, [rhiMode, rhiBaseline]);

  const secondarySpec = getMomentColorSpec(secondaryMoment, palette);

  return (
    <div
      className="split-pane-secondary"
      role="region"
      aria-label={`Secondary synced radar pane (${secondaryMoment})`}
    >
      <div ref={containerRef} className="baric-map-canvas" />

      {/* Mirrored crosshair reticle tracking Pane 1 pointer */}
      <div
        ref={crosshairRef}
        className="mirror-crosshair"
        aria-hidden="true"
      >
        <svg viewBox="0 0 28 28" width="28" height="28">
          <circle cx="14" cy="14" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M14 2V8M14 20V26M2 14H8M20 14H26" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </div>

      {/* Compact Pane 2 moment selector pill + matching color scale */}
      <div className="split-pane-hud">
        <div className="split-pane-toolbar glass-pill" role="group" aria-label="Pane 2 radar moment">
          <span className="split-pane-tag">
            Pane 2 · {selectedElevationDeg.toFixed(1)}°
          </span>
          <div className="pro-pill-moments">
            {SPLIT_MOMENTS.map((m) => (
              <button
                key={m}
                type="button"
                className={`pro-pill-moment ${secondaryMoment === m ? 'is-active' : ''}`}
                onClick={() => onChangeSecondaryMoment(m)}
                aria-pressed={secondaryMoment === m}
              >
                {m === 'RHO' ? 'CC' : m}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="pro-pill-close"
            onClick={onCloseSplit}
            aria-label="Close dual-pane split view"
            title="Close Split View"
          >
            <X size={13} aria-hidden="true" />
            <span className="show-mobile-lbl">Exit</span>
          </button>
        </div>
        <div
          className="split-pane-legend glass-pill"
          aria-label={`Pane 2 ${secondarySpec.label} color scale`}
        >
          <span className="split-legend-lbl">
            {secondarySpec.shortLabel} ({secondarySpec.unit})
          </span>
          <div className="split-legend-track">
            <div
              className="split-legend-bar"
              style={{
                background: buildGradientCss(
                  secondarySpec.stops,
                  secondarySpec.minVal,
                  secondarySpec.maxVal,
                ),
              }}
            />
            <div className="split-legend-ticks">
              {secondarySpec.ticks.map((t) => (
                <span key={t.label} style={{ left: `${t.pct}%` }}>
                  {t.label}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function syncSecondaryOverlays(map: maplibregl.Map, props: SplitRadarPaneProps): void {
  const { station, showRangeRings, rhiMode, rhiPoints, rhiBaseline, rhiHoverCoord } = props;

  const ringsSrc = map.getSource(RINGS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (ringsSrc && map.getLayer(RINGS_LINE)) {
    if (showRangeRings) {
      ringsSrc.setData(buildRangeRingsGeoJson(station.lat, station.lon, [50, 100, 150, 230]));
      map.setLayoutProperty(RINGS_LINE, 'visibility', 'visible');
    } else {
      map.setLayoutProperty(RINGS_LINE, 'visibility', 'none');
    }
  }

  const stSrc = map.getSource(STATION_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (stSrc) {
    stSrc.setData({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [station.lon, station.lat] },
          properties: { id: station.id },
        },
      ],
    });
  }

  const rhiLineSrc = map.getSource(RHI_LINE_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const rhiPtsSrc = map.getSource(RHI_PTS_SOURCE) as maplibregl.GeoJSONSource | undefined;
  const rhiHoverSrc = map.getSource(RHI_HOVER_SOURCE) as maplibregl.GeoJSONSource | undefined;

  if (rhiLineSrc && rhiPtsSrc) {
    if (rhiMode && rhiBaseline) {
      const coords = buildGeodesicLine(rhiBaseline.start, rhiBaseline.end, 48);
      rhiLineSrc.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: coords },
            properties: {},
          },
        ],
      });
      rhiPtsSrc.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: {
              type: 'Point',
              coordinates: [rhiBaseline.start.lon, rhiBaseline.start.lat],
            },
            properties: { label: 'A' },
          },
          {
            type: 'Feature',
            geometry: {
              type: 'Point',
              coordinates: [rhiBaseline.end.lon, rhiBaseline.end.lat],
            },
            properties: { label: 'B' },
          },
        ],
      });
    } else if (rhiMode && rhiPoints.length === 1) {
      rhiLineSrc.setData({ type: 'FeatureCollection', features: [] });
      rhiPtsSrc.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: {
              type: 'Point',
              coordinates: [rhiPoints[0].lon, rhiPoints[0].lat],
            },
            properties: { label: 'A' },
          },
        ],
      });
    } else {
      rhiLineSrc.setData({ type: 'FeatureCollection', features: [] });
      rhiPtsSrc.setData({ type: 'FeatureCollection', features: [] });
    }
  }

  if (rhiHoverSrc) {
    rhiHoverSrc.setData(
      rhiMode && rhiHoverCoord
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'Point',
                  coordinates: [rhiHoverCoord.lon, rhiHoverCoord.lat],
                },
                properties: {},
              },
            ],
          }
        : { type: 'FeatureCollection', features: [] },
    );
  }
}
