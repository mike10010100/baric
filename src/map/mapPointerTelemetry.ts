import type * as maplibregl from 'maplibre-gl';
import { resolveRawMoment, selectSweepForMoment } from '../nexrad/level2Parser';
import { applyStormRelativeVelocity, samplePolarTilt } from '../nexrad/polarMath';
import type * as EchoTopsModule from '../providers/echoTops';
import type * as MarineModule from '../providers/marine';
import type * as SnotelModule from '../providers/snotel';
import { sampleSteeringVectorAt } from '../providers/steeringFlow';
import type * as TemperatureModule from '../providers/temperature';
import { sampleCompositeAt } from '../providers/tileHarmonizer';
import type * as WinterForecastModule from '../providers/winterForecast';
import {
  computeVectorShearKt,
  samplePressureAt,
  sampleUpperWindAt,
  sampleWindAt,
} from '../providers/wind';
import {
  isForecastAccumMode,
  type AirQualityGrid,
  type BuoyObservation,
  type CursorTelemetry,
  type MarineGrid,
  type MetarObservation,
  type PrecipAccumGrid,
  type SingleSiteProduct,
  type SnotelObservation,
  type TemperatureGrid,
  type WindGrid,
  type WinterForecastGrid,
} from '../types/radar';
import {
  AIRNOW_MONITORS_DOT,
  AIRNOW_MONITORS_LABEL,
  ALERTS_FILL,
  BUOYS_DOT,
  FORECAST_NDFD_FILL,
  METARS_DOT,
  SNOTEL_DOT,
  SNOTEL_LABEL,
  STATIONS_DOT,
  STATIONS_GLOW,
  STORM_CELLS_DOT,
  STORM_CELLS_HALO,
  TRIP_PTS_LABEL,
  TRIP_PTS_LAYER,
  TROPICAL_EYES_LABEL,
  TROPICAL_EYES_SYMBOL,
  type RadarMapProps,
} from './radarMapConstants';

export interface AlertHoverTip {
  x: number;
  y: number;
  event: string;
  severity: string;
  color: string;
}

export interface MouseMoveContext {
  buoysById: Map<string, BuoyObservation>;
  snotelById?: Map<string, SnotelObservation>;
  windGrid: WindGrid | null;
  marineGrid: MarineGrid | null;
  tempGrid: TemperatureGrid | null;
  aqGrid: AirQualityGrid | null;
  accumGrid: PrecipAccumGrid | null;
  winterForecastGrid: WinterForecastGrid | null;
  marineMod: typeof MarineModule | null;
  snotelMod?: typeof SnotelModule | null;
  tempMod: typeof TemperatureModule | null;
  echoTopsMod: typeof EchoTopsModule | null;
  winterForecastMod: typeof WinterForecastModule | null;
  lastMoveTsRef: { current: number };
  setAlertHoverTip: (
    updater: AlertHoverTip | null | ((prev: AlertHoverTip | null) => AlertHoverTip | null),
  ) => void;
}

function queryTopFeatureId(
  map: maplibregl.Map,
  point: maplibregl.Point,
  layers: string[],
): string | undefined {
  const hits = map.queryRenderedFeatures(point, { layers });
  const raw = hits[0]?.properties?.id;
  return typeof raw === 'string' ? raw : undefined;
}

function tryHandleStationOrBuoyClick(
  map: maplibregl.Map,
  point: maplibregl.Point,
  cur: RadarMapProps,
  buoysById: Map<string, BuoyObservation>,
): boolean {
  if (map.getLayer(STATIONS_DOT)) {
    const hitId = queryTopFeatureId(map, point, [STATIONS_DOT, STATIONS_GLOW]);
    const st = hitId ? cur.stations.find((s) => s.id === hitId) : undefined;
    if (st) {
      cur.onSelectStation(st);
      return true;
    }
  }

  if (cur.wavesEnabled && map.getLayer(BUOYS_DOT)) {
    const buoyId = queryTopFeatureId(map, point, [BUOYS_DOT]);
    const buoy = buoyId ? buoysById.get(buoyId) : undefined;
    if (buoy) {
      cur.onSelectStormCell(null);
      if (cur.onSelectBuoy) {
        cur.onSelectBuoy(buoy);
      } else {
        cur.onMapClick(buoy.lat, buoy.lon);
      }
      return true;
    }
  }

  return false;
}

function tryHandleMetarClick(
  map: maplibregl.Map,
  point: maplibregl.Point,
  cur: RadarMapProps,
  metarsById: Map<string, MetarObservation>,
): boolean {
  if (!cur.metarsEnabled || !map.getLayer(METARS_DOT)) return false;
  const metarId = queryTopFeatureId(map, point, [METARS_DOT]);
  const metar = metarId ? metarsById.get(metarId) : undefined;
  if (!metar) return false;
  cur.onSelectStormCell(null);
  if (cur.onSelectMetar) {
    cur.onSelectMetar(metar);
  } else {
    cur.onMapClick(metar.lat, metar.lon);
  }
  return true;
}

function tryHandleSnotelClick(
  map: maplibregl.Map,
  point: maplibregl.Point,
  cur: RadarMapProps,
  snotelById?: Map<string, SnotelObservation>,
): boolean {
  if (!cur.snotelEnabled || !snotelById || !map.getLayer(SNOTEL_DOT)) return false;
  const layers = map.getLayer(SNOTEL_LABEL) ? [SNOTEL_DOT, SNOTEL_LABEL] : [SNOTEL_DOT];
  const snotelId = queryTopFeatureId(map, point, layers);
  const obs = snotelId ? snotelById.get(snotelId) : undefined;
  if (!obs) return false;
  cur.onSelectStormCell(null);
  if (cur.onSelectSnotel) {
    cur.onSelectSnotel(obs);
  } else {
    cur.onMapClick(obs.lat, obs.lon);
  }
  return true;
}

function tryHandleTripWaypointClick(
  map: maplibregl.Map,
  point: maplibregl.Point,
  cur: RadarMapProps,
): boolean {
  if (
    !cur.tripOpen ||
    !cur.tripEvaluation ||
    !cur.onSelectTripWaypoint ||
    !map.getLayer(TRIP_PTS_LAYER)
  ) {
    return false;
  }
  const layers = map.getLayer(TRIP_PTS_LABEL) ? [TRIP_PTS_LAYER, TRIP_PTS_LABEL] : [TRIP_PTS_LAYER];
  const hit = map.queryRenderedFeatures(point, { layers })[0];
  const rawIdx = hit?.properties?.wpIndex;
  const wpIndex = typeof rawIdx === 'number' ? rawIdx : Number(rawIdx);
  if (!Number.isInteger(wpIndex)) return false;
  const wp = cur.tripEvaluation.waypoints.find((w) => w.index === wpIndex);
  if (!wp) return false;
  cur.onSelectStormCell(null);
  cur.onSelectTripWaypoint(wp);
  return true;
}

function tryHandleTropicalClick(
  map: maplibregl.Map,
  point: maplibregl.Point,
  cur: RadarMapProps,
): boolean {
  if (!cur.tropicalEnabled || !cur.tropicalBundle || !map.getLayer(TROPICAL_EYES_SYMBOL)) {
    return false;
  }
  const hitLayers = map.getLayer(TROPICAL_EYES_LABEL)
    ? [TROPICAL_EYES_SYMBOL, TROPICAL_EYES_LABEL]
    : [TROPICAL_EYES_SYMBOL];
  const stormId = queryTopFeatureId(map, point, hitLayers);
  const storm = stormId ? cur.tropicalBundle.storms.find((s) => s.id === stormId) : undefined;
  if (!storm) return false;
  cur.onSelectStormCell(null);
  cur.onSelectTropicalCyclone?.(storm);
  return true;
}

function tryHandleAirNowClick(
  map: maplibregl.Map,
  point: maplibregl.Point,
  cur: RadarMapProps,
): boolean {
  if (cur.airQualityMode !== 'aqi' || !map.getLayer(AIRNOW_MONITORS_DOT)) return false;
  const layers = map.getLayer(AIRNOW_MONITORS_LABEL)
    ? [AIRNOW_MONITORS_DOT, AIRNOW_MONITORS_LABEL]
    : [AIRNOW_MONITORS_DOT];
  const hit = map.queryRenderedFeatures(point, { layers })[0];
  if (!hit || hit.geometry.type !== 'Point') return false;
  const [lon, lat] = hit.geometry.coordinates;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  cur.onSelectStormCell(null);
  cur.onMapClick(lat, lon);
  return true;
}

export function handleMapClickInteraction(
  map: maplibregl.Map,
  e: maplibregl.MapMouseEvent,
  cur: RadarMapProps,
  buoysById: Map<string, BuoyObservation>,
  metarsById?: Map<string, MetarObservation>,
  snotelById?: Map<string, SnotelObservation>,
): void {
  if (cur.rhiMode && !cur.rhiBaseline) {
    cur.onRhiClick?.({ lat: e.lngLat.lat, lon: e.lngLat.lng });
    return;
  }
  if (cur.measureMode) {
    cur.onMeasureClick?.({ lat: e.lngLat.lat, lon: e.lngLat.lng });
    return;
  }
  if (cur.tripPickingSlot) {
    cur.onTripMapPick?.(e.lngLat.lat, e.lngLat.lng);
    return;
  }

  if (cur.overlays.stormTracks && cur.stormTracksBundle && map.getLayer(STORM_CELLS_DOT)) {
    const cellId = queryTopFeatureId(map, e.point, [STORM_CELLS_DOT, STORM_CELLS_HALO]);
    const found = cellId ? cur.stormTracksBundle.cellsById[cellId] : undefined;
    if (found) {
      cur.onSelectStormCell(found);
      return;
    }
  }

  if (tryHandleTripWaypointClick(map, e.point, cur)) return;
  if (tryHandleTropicalClick(map, e.point, cur)) return;
  if (tryHandleStationOrBuoyClick(map, e.point, cur, buoysById)) return;
  if (metarsById && tryHandleMetarClick(map, e.point, cur, metarsById)) return;
  if (tryHandleSnotelClick(map, e.point, cur, snotelById)) return;
  if (tryHandleAirNowClick(map, e.point, cur)) return;

  if (cur.overlays.nwsAlerts && map.getLayer(ALERTS_FILL)) {
    const alertId = queryTopFeatureId(map, e.point, [ALERTS_FILL]);
    const found = alertId ? cur.alertsList.find((a) => a.id === alertId) : undefined;
    if (found) {
      cur.onSelectAlert(found);
      return;
    }
  }

  cur.onSelectStormCell(null);
  cur.onMapClick(e.lngLat.lat, e.lngLat.lng);
}

function getInteractiveHoverLayers(map: maplibregl.Map, cur: RadarMapProps): string[] {
  const candidates: Array<[boolean, string, string?]> = [
    [Boolean(cur.tripOpen), TRIP_PTS_LAYER],
    [cur.overlays.stormTracks, STORM_CELLS_DOT, STORM_CELLS_HALO],
    [true, STATIONS_DOT],
    [cur.wavesEnabled, BUOYS_DOT],
    [Boolean(cur.metarsEnabled), METARS_DOT],
    [Boolean(cur.snotelEnabled), SNOTEL_DOT],
    [cur.airQualityMode === 'aqi', AIRNOW_MONITORS_DOT],
    [Boolean(cur.tropicalEnabled), TROPICAL_EYES_SYMBOL],
    [cur.overlays.nwsAlerts, ALERTS_FILL],
  ];
  const layers: string[] = [];
  for (const [enabled, primary, secondary] of candidates) {
    if (!enabled || !map.getLayer(primary)) continue;
    layers.push(primary);
    if (secondary) layers.push(secondary);
  }
  return layers;
}

function updateHoverCursorAndAlertTip(
  map: maplibregl.Map,
  e: maplibregl.MapMouseEvent,
  cur: RadarMapProps,
  setAlertHoverTip: MouseMoveContext['setAlertHoverTip'],
): void {
  const clearTip = () => setAlertHoverTip((prev) => (prev ? null : prev));

  if ((cur.rhiMode && !cur.rhiBaseline) || cur.measureMode) {
    map.getCanvas().style.cursor = 'crosshair';
    clearTip();
    return;
  }

  const interactiveLayers = getInteractiveHoverLayers(map, cur);
  if (interactiveLayers.length === 0) {
    map.getCanvas().style.cursor = '';
    clearTip();
    return;
  }

  const hovered = map.queryRenderedFeatures(e.point, { layers: interactiveLayers });
  map.getCanvas().style.cursor = hovered.length > 0 ? 'pointer' : '';

  const topHit = hovered[0];
  if (!topHit || topHit.layer.id !== ALERTS_FILL) {
    clearTip();
    return;
  }

  const aid = typeof topHit.properties?.id === 'string' ? topHit.properties.id : undefined;
  const found = aid ? cur.alertsList.find((a) => a.id === aid) : undefined;
  if (!found) {
    clearTip();
    return;
  }

  const canvas = map.getCanvas();
  const cw = canvas.clientWidth || 800;
  const ch = canvas.clientHeight || 600;
  setAlertHoverTip({
    x: Math.min(cw - 190, Math.max(12, e.point.x + 14)),
    y: Math.min(ch - 88, Math.max(72, e.point.y - 36)),
    event: found.event,
    severity: found.severity,
    color: found.categoryColor,
  });
}

function updateMeasureAndRhiPreview(cur: RadarMapProps, lat: number, lon: number): void {
  if (cur.rhiMode && !cur.rhiBaseline && cur.rhiPoints.length === 1) {
    cur.onRhiPreview?.({ lat, lon });
  }
  if (cur.measureMode && cur.measurePoints.length === 1) {
    cur.onMeasurePreview?.({ lat, lon });
    const midLat = (cur.measurePoints[0].lat + lat) * 0.5;
    const midLon = (cur.measurePoints[0].lon + lon) * 0.5;
    const af = cur.frames[cur.activeFrameIndex];
    const hr = Math.max(0, (af?.forecastMinutes ?? 0) / 60);
    const steering = sampleSteeringVectorAt(midLat, midLon, { hourFloat: hr });
    cur.onMeasureSteeringChange?.(steering);
  }
}

function getSingleSiteUnit(momentKey: SingleSiteProduct): string {
  if (momentKey === 'REF') return 'dBZ';
  if (momentKey === 'VEL' || momentKey === 'SRV') return 'kt';
  if (momentKey === 'RHO') return 'ρhv';
  if (momentKey === 'ZDR') return 'dB';
  if (momentKey === 'SW') return 'm/s';
  return '°';
}

function samplePolarMomentTelemetry(
  cur: RadarMapProps,
  momentKey: SingleSiteProduct,
  lat: number,
  lon: number,
) {
  if (!cur.level2Volume || !cur.selectedStation) return null;
  const rawMoment = resolveRawMoment(momentKey);
  const tilt = selectSweepForMoment(cur.level2Volume, cur.selectedElevationDeg, momentKey);
  const slice = tilt?.moments[rawMoment];
  if (!tilt || !slice) return null;

  const sample = samplePolarTilt(
    cur.selectedStation.lat,
    cur.selectedStation.lon,
    cur.selectedStation.elevationM,
    tilt,
    slice,
    lat,
    lon,
  );
  if (!sample) return null;

  let displayVal = sample.value;
  if (displayVal !== null) {
    if (momentKey === 'SRV') {
      displayVal =
        applyStormRelativeVelocity(displayVal, sample.azimuthDeg, cur.stormMotion) * 1.94384;
    } else if (momentKey === 'VEL') {
      displayVal = displayVal * 1.94384;
    }
  }

  return {
    sample,
    displayVal,
    unit: getSingleSiteUnit(momentKey),
    elevationDeg: tilt.elevationDeg,
  };
}

function buildSingleSiteTelemetry(
  cur: RadarMapProps,
  lat: number,
  lon: number,
): CursorTelemetry | null {
  if (
    !cur.proMode ||
    !cur.selectedStation ||
    cur.selectedStation.stationType !== 'WSR-88D' ||
    !cur.level2Volume
  ) {
    return null;
  }

  const primary = samplePolarMomentTelemetry(cur, cur.selectedMoment, lat, lon);
  if (!primary) return null;

  const secondary = cur.splitView
    ? samplePolarMomentTelemetry(cur, cur.secondaryMoment, lat, lon)
    : null;

  return {
    lat,
    lon,
    stationId: cur.selectedStation.id,
    rangeKm: primary.sample.rangeKm,
    azimuthDeg: primary.sample.azimuthDeg,
    beamHeightFt: primary.sample.beamHeightFt,
    beamHeightM: primary.sample.beamHeightM,
    value: primary.displayVal,
    unit: primary.unit,
    moment: cur.selectedMoment,
    elevationDeg: primary.elevationDeg,
    secondaryMoment: secondary ? cur.secondaryMoment : undefined,
    secondaryValue: secondary ? secondary.displayVal : undefined,
    secondaryUnit: secondary ? secondary.unit : undefined,
  };
}

function resolveCursorEchoTop(
  cur: RadarMapProps,
  echoTopsMod: typeof EchoTopsModule | null,
  zoom: number,
  activeIsoTime: string,
  isHrrr: boolean,
  compDbz: number | null,
  lat: number,
  lon: number,
): { echoTopKft: number | null; echoTopSource: 'measured' | 'estimated' | null } {
  if (!cur.view3D || !cur.stormRelief3D || compDbz === null || !echoTopsMod) {
    return { echoTopKft: null, echoTopSource: null };
  }
  const measured = !isHrrr ? echoTopsMod.sampleEchoTopAt(lat, lon, zoom, activeIsoTime) : null;
  if (measured) {
    return { echoTopKft: measured.kft, echoTopSource: 'measured' };
  }
  if (cur.estimatedRelief3D && (isHrrr || !echoTopsMod.isPointInNoaaEchoTops(lat, lon))) {
    const est = echoTopsMod.estimateEchoTopKftFromDbz(compDbz);
    if (est >= 2) {
      return { echoTopKft: est, echoTopSource: 'estimated' };
    }
  }
  return { echoTopKft: null, echoTopSource: null };
}

function sampleAqFieldNearest(
  arr: Float32Array,
  grid: AirQualityGrid,
  lat: number,
  lon: number,
  hourFloat: number,
): number | null {
  const lonSpan = Math.max(1e-4, grid.east - grid.west);
  const latSpan = Math.max(1e-4, grid.north - grid.south);
  const gridMid = 0.5 * (grid.west + grid.east);
  const fx = (lon + Math.round((gridMid - lon) / 360) * 360 - grid.west) / lonSpan;
  const fy = (lat - grid.south) / latSpan;
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
  const c = Math.min(grid.cols - 1, Math.max(0, Math.round(fx * (grid.cols - 1))));
  const r = Math.min(grid.rows - 1, Math.max(0, Math.round(fy * (grid.rows - 1))));
  const h = Math.max(0, Math.min(grid.hours - 1, Math.round(hourFloat)));
  const val = arr[h * grid.rows * grid.cols + r * grid.cols + c];
  return Number.isFinite(val) ? val : null;
}

function sampleHoveredAirQuality(
  cur: RadarMapProps,
  aqGrid: AirQualityGrid | null,
  lat: number,
  lon: number,
  hourFloat: number,
): { aqi: number | null; pm25: number | null; uv: number | null } {
  if (!cur.airQualityMode || cur.airQualityMode === 'off' || !aqGrid?.hasData) {
    return { aqi: null, pm25: null, uv: null };
  }
  if (cur.airQualityMode === 'uv') {
    return {
      aqi: null,
      pm25: null,
      uv: sampleAqFieldNearest(aqGrid.uvIndex, aqGrid, lat, lon, hourFloat),
    };
  }
  return {
    aqi: sampleAqFieldNearest(aqGrid.usAqi, aqGrid, lat, lon, hourFloat),
    pm25: sampleAqFieldNearest(aqGrid.pm25, aqGrid, lat, lon, hourFloat),
    uv: null,
  };
}

function queryHighestNdfdHoverLabel(
  map: maplibregl.Map,
  point: maplibregl.Point,
  mode: 'snowFcst' | 'iceFcst',
  tag: string,
  imperial: boolean,
): string | null {
  if (!map.getLayer(FORECAST_NDFD_FILL)) return null;
  try {
    const hits = map.queryRenderedFeatures(point, { layers: [FORECAST_NDFD_FILL] });
    if (hits.length === 0) return null;
    let best = hits[0].properties as Record<string, unknown> | undefined;
    let bestOrder = Number(best?.sortOrder ?? 0);
    for (let i = 1; i < hits.length; i++) {
      const p = hits[i].properties as Record<string, unknown> | undefined;
      const ord = Number(p?.sortOrder ?? 0);
      if (ord > bestOrder) {
        bestOrder = ord;
        best = p;
      }
    }
    const rawLbl = imperial ? best?.labelImp : best?.labelMetric;
    if (typeof rawLbl !== 'string' || rawLbl.length === 0) return null;
    return `${mode === 'snowFcst' ? 'Snow Fcst' : 'Ice Fcst'} ${rawLbl} (${tag})`;
  } catch {
    return null;
  }
}

function sampleHoveredForecastAccum(
  map: maplibregl.Map,
  point: maplibregl.Point,
  cur: RadarMapProps,
  ctx: MouseMoveContext,
  lat: number,
  lon: number,
): string | null {
  const mode = cur.precipAccumMode ?? 'off';
  if (!isForecastAccumMode(mode)) return null;
  const step = cur.forecastAccumStep ?? 'total';
  const tag = step === 'total' ? '72h' : `+${step}–${step + 6}h`;

  if (mode === 'snowFcst' || mode === 'iceFcst') {
    const ndfdLabel = queryHighestNdfdHoverLabel(
      map,
      point,
      mode,
      tag,
      cur.units.distance === 'mi',
    );
    if (ndfdLabel) return ndfdLabel;
  }

  return ctx.winterForecastMod
    ? ctx.winterForecastMod.sampleWinterForecastAt(
        ctx.winterForecastGrid,
        mode,
        step,
        lat,
        lon,
        cur.units,
      )
    : null;
}

function sampleHoveredAccum(
  cur: RadarMapProps,
  grid: PrecipAccumGrid | null,
  lat: number,
  lon: number,
): { rain24Mm: number | null; rain72Mm: number | null; snowDepthM: number | null } {
  const mode = cur.precipAccumMode ?? 'off';
  if (mode === 'off' || isForecastAccumMode(mode) || !grid) {
    return { rain24Mm: null, rain72Mm: null, snowDepthM: null };
  }
  const lonSpan = Math.max(1e-4, grid.east - grid.west);
  const latSpan = Math.max(1e-4, grid.north - grid.south);
  const mid = 0.5 * (grid.west + grid.east);
  const fx = (lon + Math.round((mid - lon) / 360) * 360 - grid.west) / lonSpan;
  const fy = (lat - grid.south) / latSpan;
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) {
    return { rain24Mm: null, rain72Mm: null, snowDepthM: null };
  }
  const c = Math.min(grid.cols - 1, Math.max(0, Math.round(fx * (grid.cols - 1))));
  const r = Math.min(grid.rows - 1, Math.max(0, Math.round(fy * (grid.rows - 1))));
  const idx = r * grid.cols + c;
  return {
    rain24Mm: mode === 'qpe24' ? grid.rain24Mm[idx] : null,
    rain72Mm: mode === 'qpe72' ? grid.rain72Mm[idx] : null,
    snowDepthM: mode === 'snow' ? grid.snowDepthM[idx] : null,
  };
}

function sampleHoveredBuoy(
  map: maplibregl.Map,
  point: maplibregl.Point,
  wavesEnabled: boolean,
  buoysById: Map<string, BuoyObservation>,
): BuoyObservation | null {
  if (!wavesEnabled || !map.getLayer(BUOYS_DOT)) return null;
  const bid = queryTopFeatureId(map, point, [BUOYS_DOT]);
  return bid ? (buoysById.get(bid) ?? null) : null;
}

function sampleHoveredSnotelLabel(
  map: maplibregl.Map,
  point: maplibregl.Point,
  cur: RadarMapProps,
  ctx: MouseMoveContext,
): string | null {
  if (!cur.snotelEnabled || !ctx.snotelById || !ctx.snotelMod || !map.getLayer(SNOTEL_DOT)) {
    return null;
  }
  const layers = map.getLayer(SNOTEL_LABEL) ? [SNOTEL_DOT, SNOTEL_LABEL] : [SNOTEL_DOT];
  const sid = queryTopFeatureId(map, point, layers);
  const obs = sid ? ctx.snotelById.get(sid) : undefined;
  return obs ? ctx.snotelMod.formatSnotelHoverLabel(obs, cur.units) : null;
}

function buildCompositeTelemetry(
  map: maplibregl.Map,
  e: maplibregl.MapMouseEvent,
  cur: RadarMapProps,
  ctx: MouseMoveContext,
  lat: number,
  lon: number,
): CursorTelemetry {
  const activeFrame = cur.frames[cur.activeFrameIndex];
  const zoom = map.getZoom();
  const activeIsoTime = activeFrame?.isoTime ?? '';
  const compSample = sampleCompositeAt(lat, lon, zoom, activeIsoTime, cur.winterPrecip);
  const forecastHour = Math.max(0, (activeFrame?.forecastMinutes ?? 0) / 60);

  const windSample =
    cur.windEnabled && ctx.windGrid ? sampleWindAt(ctx.windGrid, lat, lon, forecastHour) : null;
  const upperWindSample =
    cur.windEnabled && cur.windAltitude === 'stacked' && ctx.windGrid
      ? sampleUpperWindAt(ctx.windGrid, lat, lon, forecastHour)
      : null;
  const windShearKt =
    windSample && upperWindSample ? computeVectorShearKt(windSample, upperWindSample) : null;
  const pressureSample =
    cur.isobarsEnabled && ctx.windGrid
      ? samplePressureAt(ctx.windGrid, lat, lon, forecastHour)
      : null;
  const marineSample =
    cur.wavesEnabled && ctx.marineGrid && ctx.marineMod
      ? ctx.marineMod.sampleMarineAt(ctx.marineGrid, lat, lon, forecastHour)
      : null;
  const tempField = cur.tempField ?? 'temp';
  const tempSampleC =
    cur.tempEnabled && ctx.tempGrid && ctx.tempMod && tempField === 'temp'
      ? ctx.tempMod.sampleTemperatureAt(ctx.tempGrid, lat, lon, forecastHour, 'temp')
      : null;
  const dewpointSampleC =
    cur.tempEnabled && ctx.tempGrid && ctx.tempMod && tempField === 'dewpoint'
      ? ctx.tempMod.sampleTemperatureAt(ctx.tempGrid, lat, lon, forecastHour, 'dewpoint')
      : null;
  const aqSample = sampleHoveredAirQuality(cur, ctx.aqGrid, lat, lon, forecastHour);
  const accumSample = sampleHoveredAccum(cur, ctx.accumGrid, lat, lon);
  const forecastAccumLabel = sampleHoveredForecastAccum(map, e.point, cur, ctx, lat, lon);
  const snotelLabel = sampleHoveredSnotelLabel(map, e.point, cur, ctx);
  const hoveredBuoy = sampleHoveredBuoy(map, e.point, cur.wavesEnabled, ctx.buoysById);

  const { echoTopKft, echoTopSource } = resolveCursorEchoTop(
    cur,
    ctx.echoTopsMod,
    zoom,
    activeIsoTime,
    activeFrame?.kind === 'hrrr',
    compSample?.dbz ?? null,
    lat,
    lon,
  );

  return {
    lat,
    lon,
    compositeDbz: compSample?.dbz ?? null,
    compositePrecipType: compSample?.precipType ?? null,
    echoTopKft,
    echoTopSource,
    windSpeedKmh: windSample?.speedKmh ?? null,
    windDirectionDeg: windSample?.directionFromDeg ?? null,
    windAltitude: cur.windEnabled ? cur.windAltitude : undefined,
    windUpperSpeedKmh: upperWindSample?.speedKmh ?? null,
    windUpperDirectionDeg: upperWindSample?.directionFromDeg ?? null,
    windShearKt,
    pressureHpa: pressureSample,
    airQualityAqi: aqSample.aqi,
    airQualityPm25: aqSample.pm25,
    airQualityUv: aqSample.uv,
    accumRain24Mm: accumSample.rain24Mm,
    accumRain72Mm: accumSample.rain72Mm,
    accumSnowDepthM: accumSample.snowDepthM,
    forecastAccumLabel,
    snotelLabel,
    waveHeightM: hoveredBuoy?.waveHeightM ?? marineSample?.waveHeightM ?? null,
    wavePeriodS: hoveredBuoy?.dominantPeriodS ?? marineSample?.wavePeriodS ?? null,
    waveDirDeg: hoveredBuoy?.meanWaveDirDeg ?? marineSample?.waveDirDeg ?? null,
    buoyId: hoveredBuoy?.id ?? null,
    buoyWaterTempC: hoveredBuoy?.waterTempC ?? null,
    swellHeightM: marineSample?.swellHeightM ?? null,
    tempC: tempSampleC,
    dewpointC: dewpointSampleC,
  };
}

export function handleMapMouseMoveInteraction(
  map: maplibregl.Map,
  e: maplibregl.MapMouseEvent,
  cur: RadarMapProps,
  ctx: MouseMoveContext,
): void {
  if (cur.splitView) {
    cur.dualPaneSyncBus.setSecondaryMirrorCoord?.({
      lat: e.lngLat.lat,
      lon: e.lngLat.lng,
    });
  }

  updateHoverCursorAndAlertTip(map, e, cur, ctx.setAlertHoverTip);

  const now = performance.now();
  if (now - ctx.lastMoveTsRef.current < 40) return;
  ctx.lastMoveTsRef.current = now;

  const lat = e.lngLat.lat;
  const lon = e.lngLat.lng;

  updateMeasureAndRhiPreview(cur, lat, lon);

  const polarTelemetry = buildSingleSiteTelemetry(cur, lat, lon);
  if (polarTelemetry) {
    cur.onTelemetryChange(polarTelemetry);
    return;
  }

  cur.onTelemetryChange(buildCompositeTelemetry(map, e, cur, ctx, lat, lon));
}
