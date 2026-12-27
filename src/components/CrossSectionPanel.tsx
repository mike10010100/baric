import { useEffect, useMemo, useRef, useState } from 'react';
import { Crosshair, Layers, Scissors, Sparkles, X } from 'lucide-react';
import { buildLut, getMomentColorSpec } from '../data/palettes';
import { computeCrossSection, type CrossSectionResult } from '../nexrad/crossSection';
import {
  fetchTerrainProfileAlongCoords,
  type TerrainProfileResult,
} from '../nexrad/terrainProfile';
import type {
  CrossSectionBaseline,
  Level2Volume,
  MeasurePoint,
  PaletteId,
  RadarStation,
  SingleSiteProduct,
  StormMotionVector,
  UnitPreferences,
} from '../types/radar';

interface CrossSectionPanelProps {
  active: boolean;
  station: RadarStation | null;
  volume: Level2Volume | null;
  moment: SingleSiteProduct;
  onChangeMoment: (m: SingleSiteProduct) => void;
  palette: PaletteId;
  units: UnitPreferences;
  stormMotion: StormMotionVector;
  points: MeasurePoint[];
  baseline: CrossSectionBaseline | null;
  onAutoSliceCore: () => void;
  onRedraw: () => void;
  onClose: () => void;
  onHoverCoord: (pt: MeasurePoint | null) => void;
}

const RHI_MOMENTS: SingleSiteProduct[] = ['REF', 'VEL', 'SRV', 'RHO', 'ZDR'];
const MS_TO_KT = 1.94384;
const KM_TO_MI = 0.621371;
const KM_TO_KFT = 3.28084;

const PAD_L = 42;
const PAD_R = 34;
const PAD_T = 10;
const PAD_B = 22;

interface CrossSectionHover {
  col: number;
  row: number;
  altKm: number;
  distKm: number;
  value: number | null;
}

interface PlotMetrics {
  plotW: number;
  plotH: number;
  cols: number;
  colDenom: number;
  safeMaxAlt: number;
}

function drawBlindZoneOverlay(
  ctx: CanvasRenderingContext2D,
  lowestBeamKm: Float32Array,
  m: PlotMetrics,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(PAD_L, PAD_T + m.plotH);
  for (let x = 0; x < m.cols; x++) {
    const pxX = PAD_L + (x / m.colDenom) * m.plotW;
    const hFrac = Math.max(0, Math.min(1, lowestBeamKm[x] / m.safeMaxAlt));
    ctx.lineTo(pxX, PAD_T + m.plotH * (1 - hFrac));
  }
  ctx.lineTo(PAD_L + m.plotW, PAD_T + m.plotH);
  ctx.closePath();
  ctx.fillStyle = 'rgba(15, 23, 42, 0.52)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  ctx.stroke();
  ctx.restore();
}

function drawTerrainProfileOverlay(
  ctx: CanvasRenderingContext2D,
  terrainProfile: TerrainProfileResult | null,
  m: PlotMetrics,
): void {
  if (!terrainProfile || terrainProfile.elevationsKm.length !== m.cols) return;
  const elev = terrainProfile.elevationsKm;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(PAD_L, PAD_T + m.plotH);
  for (let x = 0; x < m.cols; x++) {
    const pxX = PAD_L + (x / m.colDenom) * m.plotW;
    const tFrac = Math.max(0, Math.min(1, elev[x] / m.safeMaxAlt));
    ctx.lineTo(pxX, PAD_T + m.plotH * (1 - tFrac));
  }
  ctx.lineTo(PAD_L + m.plotW, PAD_T + m.plotH);
  ctx.closePath();

  const terrGrad = ctx.createLinearGradient(0, PAD_T + m.plotH * 0.72, 0, PAD_T + m.plotH);
  terrGrad.addColorStop(0, 'rgba(120, 82, 48, 0.88)');
  terrGrad.addColorStop(0.55, 'rgba(51, 43, 42, 0.94)');
  terrGrad.addColorStop(1, 'rgba(15, 23, 38, 0.98)');
  ctx.fillStyle = terrGrad;
  ctx.fill();

  ctx.beginPath();
  for (let x = 0; x < m.cols; x++) {
    const pxX = PAD_L + (x / m.colDenom) * m.plotW;
    const tFrac = Math.max(0, Math.min(1, elev[x] / m.safeMaxAlt));
    const pxY = PAD_T + m.plotH * (1 - tFrac);
    if (x === 0) ctx.moveTo(pxX, pxY);
    else ctx.lineTo(pxX, pxY);
  }
  ctx.strokeStyle = 'rgba(245, 158, 11, 0.82)';
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.restore();
}

function drawElevationBeamsAndLabels(
  ctx: CanvasRenderingContext2D,
  beamCurves: CrossSectionResult['beamCurves'],
  m: PlotMetrics,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(PAD_L, PAD_T, m.plotW, m.plotH);
  ctx.clip();
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.14)';
  ctx.lineWidth = 0.8;

  const labelTargets: Array<{ y: number; text: string }> = [];
  for (const curve of beamCurves) {
    ctx.beginPath();
    for (let x = 0; x < m.cols; x += 2) {
      const pxX = PAD_L + (x / m.colDenom) * m.plotW;
      const pxY = PAD_T + m.plotH * (1 - curve.heightsKm[x] / m.safeMaxAlt);
      if (x === 0) ctx.moveTo(pxX, pxY);
      else ctx.lineTo(pxX, pxY);
    }
    ctx.stroke();

    const endH = curve.heightsKm[m.cols - 1];
    if (endH >= 0.4 && endH <= m.safeMaxAlt - 0.5) {
      labelTargets.push({
        y: PAD_T + m.plotH * (1 - endH / m.safeMaxAlt),
        text: `${curve.elevationDeg.toFixed(1)}°`,
      });
    }
  }
  ctx.restore();

  ctx.font = '500 9px "JetBrains Mono", monospace';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.78)';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  let lastLblY = Infinity;
  for (const lbl of labelTargets) {
    if (Math.abs(lastLblY - lbl.y) >= 13) {
      ctx.fillText(lbl.text, PAD_L + m.plotW + 4, lbl.y);
      lastLblY = lbl.y;
    }
  }
}

function selectAltitudeStepsKm(safeMaxAlt: number, isImpDist: boolean): number[] {
  if (safeMaxAlt <= 10) {
    return isImpDist ? [0, 1.524, 3.048, 4.572, 6.096, 7.62] : [0, 2, 4, 6, 8];
  }
  return isImpDist ? [0, 3.048, 6.096, 9.144, 12.192, 15.24, 18.288] : [0, 3, 6, 9, 12, 15, 18];
}

function drawAltitudeGridLines(
  ctx: CanvasRenderingContext2D,
  isImpDist: boolean,
  m: PlotMetrics,
): void {
  const altStepsKm = selectAltitudeStepsKm(m.safeMaxAlt, isImpDist);
  ctx.font = '500 9.5px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const aKm of altStepsKm) {
    if (aKm > m.safeMaxAlt + 0.35) continue;
    const yPx = PAD_T + m.plotH * (1 - Math.min(m.safeMaxAlt, aKm) / m.safeMaxAlt);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(PAD_L, yPx);
    ctx.lineTo(PAD_L + m.plotW, yPx);
    ctx.stroke();

    ctx.fillStyle = '#94a3b8';
    ctx.fillText(
      isImpDist ? `${Math.round(aKm * KM_TO_KFT)}k` : `${Math.round(aKm)}km`,
      PAD_L - 6,
      yPx,
    );
  }
}

function formatDistanceTickLabel(frac: number, distVal: number, unitStr: string): string {
  if (frac === 0) return `A · 0 ${unitStr}`;
  if (frac === 1) return `${distVal.toFixed(0)} ${unitStr} · B`;
  return `${distVal.toFixed(0)} ${unitStr}`;
}

function drawPlotAxesAndTicks(
  ctx: CanvasRenderingContext2D,
  lengthKm: number,
  units: UnitPreferences,
  m: PlotMetrics,
): void {
  const isImpDist = units.distance === 'mi';
  drawAltitudeGridLines(ctx, isImpDist, m);

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.32)';
  ctx.lineWidth = 1;
  ctx.strokeRect(PAD_L, PAD_T, m.plotW, m.plotH);

  ctx.textBaseline = 'top';
  const unitStr = isImpDist ? 'mi' : 'km';
  for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
    const xPx = PAD_L + frac * m.plotW;
    const distVal = isImpDist ? lengthKm * frac * KM_TO_MI : lengthKm * frac;
    ctx.textAlign = frac === 0 ? 'left' : frac === 1 ? 'right' : 'center';
    ctx.fillStyle = frac === 0 || frac === 1 ? '#f59e0b' : '#94a3b8';
    ctx.fillText(formatDistanceTickLabel(frac, distVal, unitStr), xPx, PAD_T + m.plotH + 5);
  }
}

function drawHoverCrosshairs(
  ctx: CanvasRenderingContext2D,
  activeHover: CrossSectionHover | null,
  m: PlotMetrics,
): void {
  if (!activeHover) return;
  const hx = PAD_L + (activeHover.col / m.colDenom) * m.plotW;
  const hy = PAD_T + m.plotH * (1 - activeHover.altKm / m.safeMaxAlt);
  ctx.save();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(hx, PAD_T);
  ctx.lineTo(hx, PAD_T + m.plotH);
  ctx.moveTo(PAD_L, hy);
  ctx.lineTo(PAD_L + m.plotW, hy);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#38bdf8';
  ctx.beginPath();
  ctx.arc(hx, hy, 3.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function renderCrossSectionCanvas(params: {
  canvas: HTMLCanvasElement;
  sliceData: CrossSectionResult;
  rasterCanvas: HTMLCanvasElement | null;
  terrainProfile: TerrainProfileResult | null;
  units: UnitPreferences;
  activeHover: CrossSectionHover | null;
  canvasBox: { w: number; h: number };
}): void {
  const { canvas, sliceData, rasterCanvas, terrainProfile, units, activeHover, canvasBox } = params;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(260, Math.round(canvasBox.w || rect.width));
  const cssH = Math.max(150, Math.round(canvasBox.h || rect.height));

  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#070f1d';
  ctx.fillRect(0, 0, cssW, cssH);

  const metrics: PlotMetrics = {
    plotW: Math.max(60, cssW - PAD_L - PAD_R),
    plotH: Math.max(60, cssH - PAD_T - PAD_B),
    cols: sliceData.cols,
    colDenom: Math.max(1, sliceData.cols - 1),
    safeMaxAlt: sliceData.maxAltitudeKm > 0 ? sliceData.maxAltitudeKm : 1,
  };

  ctx.fillStyle = '#050b16';
  ctx.fillRect(PAD_L, PAD_T, metrics.plotW, metrics.plotH);
  if (rasterCanvas) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(rasterCanvas, PAD_L, PAD_T, metrics.plotW, metrics.plotH);
  }

  drawBlindZoneOverlay(ctx, sliceData.lowestBeamKm, metrics);
  drawTerrainProfileOverlay(ctx, terrainProfile, metrics);
  drawElevationBeamsAndLabels(ctx, sliceData.beamCurves, metrics);
  drawPlotAxesAndTicks(ctx, sliceData.lengthKm, units, metrics);
  drawHoverCrosshairs(ctx, activeHover, metrics);
  ctx.restore();
}

export function CrossSectionPanel(props: CrossSectionPanelProps) {
  const {
    active,
    station,
    volume,
    moment,
    onChangeMoment,
    palette,
    units,
    stormMotion,
    points,
    baseline,
    onAutoSliceCore,
    onRedraw,
    onClose,
    onHoverCoord,
  } = props;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [terrainState, setTerrainState] = useState<{
    key: string;
    result: TerrainProfileResult | null;
  }>({ key: '', result: null });
  const [canvasBox, setCanvasBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [ceilingOverride, setCeilingOverride] = useState<'auto' | 'low' | 'high'>('auto');
  const [hoverInfo, setHoverInfo] = useState<{
    col: number;
    row: number;
    altKm: number;
    distKm: number;
    value: number | null;
  } | null>(null);

  // Auto-scale RHI vertical ceiling for shallow winter/clear-air VCPs (max tilt <= 6.2 deg -> 8 km / ~26k ft)
  const autoCeilingKm = useMemo(() => {
    if (!volume || volume.tilts.length === 0) return 18;
    let maxElev = 0;
    for (const t of volume.tilts) {
      if (t.elevationDeg > maxElev) maxElev = t.elevationDeg;
    }
    return maxElev > 0 && maxElev <= 6.2 ? 8 : 18;
  }, [volume]);

  const effectiveCeilingKm =
    ceilingOverride === 'low' ? 8 : ceilingOverride === 'high' ? 18 : autoCeilingKm;

  const sliceData = useMemo(() => {
    if (!active || !station || !volume || !baseline) return null;
    return computeCrossSection(
      station,
      volume,
      moment,
      baseline,
      stormMotion,
      220,
      108,
      effectiveCeilingKm,
    );
  }, [active, station, volume, moment, baseline, stormMotion, effectiveCeilingKm]);

  // Sample real Mapterhorn Terrarium DEM terrain elevation along the A -> B baseline
  const baselineKey = baseline
    ? `${baseline.start.lat.toFixed(4)},${baseline.start.lon.toFixed(4)}->${baseline.end.lat.toFixed(4)},${baseline.end.lon.toFixed(4)}`
    : '';
  const terrainSliceKey =
    sliceData && baselineKey ? `${baselineKey}|${sliceData.coords.length}` : '';
  const latestCoordsRef = useRef<MeasurePoint[]>([]);

  useEffect(() => {
    latestCoordsRef.current = sliceData?.coords ?? [];
  }, [sliceData]);

  const lowestBeamKmRef = useRef<Float32Array | null>(null);
  useEffect(() => {
    lowestBeamKmRef.current = sliceData?.lowestBeamKm ?? null;
  }, [sliceData]);

  useEffect(() => {
    if (!terrainSliceKey) return undefined;
    const coords = latestCoordsRef.current;
    const lowestBeamKm = lowestBeamKmRef.current;
    if (coords.length === 0 || !lowestBeamKm) return undefined;
    const ctrl = new AbortController();
    fetchTerrainProfileAlongCoords(coords, lowestBeamKm, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) setTerrainState({ key: terrainSliceKey, result: res });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setTerrainState({ key: terrainSliceKey, result: null });
      });
    return () => ctrl.abort();
  }, [terrainSliceKey]);

  const terrainProfile = terrainState.key === terrainSliceKey ? terrainState.result : null;
  const activeHover = sliceData ? hoverInfo : null;

  const spec = useMemo(() => getMomentColorSpec(moment, palette), [moment, palette]);

  // Pre-rasterize RHI data texture only when sliceData or color spec changes (not on hover!)
  const rasterCanvas = useMemo(() => {
    if (!sliceData) return null;
    const { cols, rows, values } = sliceData;
    if (cols <= 0 || rows <= 0) return null;
    const lut = buildLut(spec.stops, spec.minVal, spec.maxVal);
    const span = spec.maxVal - spec.minVal || 1;
    const offscreen = document.createElement('canvas');
    offscreen.width = cols;
    offscreen.height = rows;
    const octx = offscreen.getContext('2d');
    if (!octx) return null;
    const img = octx.createImageData(cols, rows);
    const px = img.data;
    for (let y = 0; y < rows; y++) {
      // Canvas row 0 is top (maxAltitudeKm), sliceData row 0 is ground (0 km)
      const srcRow = rows - 1 - y;
      const srcOff = srcRow * cols;
      const dstOff = y * cols * 4;
      for (let x = 0; x < cols; x++) {
        const val = values[srcOff + x];
        if (Number.isNaN(val)) continue;
        const norm = Math.max(0, Math.min(1, (val - spec.minVal) / span));
        const lutIdx = Math.round(norm * 255) * 4;
        const o = dstOff + x * 4;
        px[o] = lut[lutIdx];
        px[o + 1] = lut[lutIdx + 1];
        px[o + 2] = lut[lutIdx + 2];
        px[o + 3] = lut[lutIdx + 3];
      }
    }
    octx.putImageData(img, 0, 0);
    return offscreen;
  }, [sliceData, spec]);

  // Redraw HiDPI canvas cleanly whenever container resizes (window resize / orientation change)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !sliceData) return undefined;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      setCanvasBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    });
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [sliceData]);

  // Clear synced map hover dot whenever panel closes or baseline resets
  useEffect(() => {
    if (!sliceData) {
      onHoverCoord(null);
    }
  }, [sliceData, onHoverCoord]);

  // Render HiDPI vertical cross-section canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !sliceData) return;
    renderCrossSectionCanvas({
      canvas,
      sliceData,
      rasterCanvas,
      terrainProfile,
      units,
      activeHover,
      canvasBox,
    });
  }, [sliceData, rasterCanvas, terrainProfile, units, activeHover, canvasBox]);

  if (!active || !station) return null;

  // Compact baseline-picking bar when user hasn't finished placing A -> B yet
  if (!baseline || !sliceData) {
    return (
      <div
        className="rhi-picker-bar glass-pill"
        role="region"
        aria-label="3D vertical cross-section baseline picker"
      >
        <Scissors size={14} className="accent" aria-hidden="true" />
        <span className="rhi-picker-text">
          {points.length === 0
            ? 'Tap point A then B on the map to slice vertically'
            : 'Tap point B to complete the vertical slice'}
        </span>
        <button
          type="button"
          className="rhi-action-pill is-accent"
          onClick={onAutoSliceCore}
          disabled={!volume}
          title="Automatically drop a 90 km vertical slice through the strongest reflectivity core"
        >
          <Sparkles size={12} aria-hidden="true" />
          <span>Auto-Slice Core</span>
        </button>
        <button
          type="button"
          className="icon-mini-btn"
          onClick={onClose}
          aria-label="Cancel vertical cross-section"
          title="Close 3D Slice (Esc)"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    );
  }

  const formatVal = (v: number | null): string => {
    if (v === null || Number.isNaN(v)) return 'No echo';
    const isVel = moment === 'VEL' || moment === 'SRV';
    const display = isVel ? v * MS_TO_KT : v;
    const sign = isVel && display > 0 ? '+' : '';
    const fixed = moment === 'RHO' ? display.toFixed(2) : display.toFixed(1);
    return `${sign}${fixed} ${spec.unit}`;
  };

  const echoTopStr =
    sliceData.echoTopKm != null
      ? units.distance === 'mi'
        ? `${(sliceData.echoTopKm * KM_TO_KFT).toFixed(1)} kft`
        : `${sliceData.echoTopKm.toFixed(1)} km`
      : null;

  const peakAltStr =
    sliceData.peakAltKm != null
      ? units.distance === 'mi'
        ? `${(sliceData.peakAltKm * KM_TO_KFT).toFixed(1)} kft`
        : `${sliceData.peakAltKm.toFixed(1)} km`
      : null;

  const maxTerrainStr =
    terrainProfile && terrainProfile.maxTerrainKm >= 0.05
      ? units.distance === 'mi'
        ? `${(terrainProfile.maxTerrainKm * KM_TO_KFT).toFixed(1)} kft`
        : `${terrainProfile.maxTerrainKm.toFixed(1)} km`
      : null;

  const hoverGroundKm =
    activeHover && terrainProfile && activeHover.col < terrainProfile.elevationsKm.length
      ? terrainProfile.elevationsKm[activeHover.col]
      : null;

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !sliceData) return;
    const rect = canvas.getBoundingClientRect();
    const pxX = e.clientX - rect.left;
    const pxY = e.clientY - rect.top;
    const plotW = Math.max(60, rect.width - PAD_L - PAD_R);
    const plotH = Math.max(60, rect.height - PAD_T - PAD_B);

    const nx = (pxX - PAD_L) / plotW;
    const ny = 1 - (pxY - PAD_T) / plotH;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) {
      setHoverInfo(null);
      onHoverCoord(null);
      return;
    }

    const colDenom = Math.max(1, sliceData.cols - 1);
    const col = Math.max(0, Math.min(sliceData.cols - 1, Math.round(nx * colDenom)));
    const row = Math.max(0, Math.min(sliceData.rows - 1, Math.round(ny * (sliceData.rows - 1))));
    const rawVal = sliceData.values[row * sliceData.cols + col];
    const altKm = ((row + 0.5) / Math.max(1, sliceData.rows)) * sliceData.maxAltitudeKm;
    const distKm = (col / colDenom) * sliceData.lengthKm;

    setHoverInfo({
      col,
      row,
      altKm,
      distKm,
      value: Number.isNaN(rawVal) ? null : rawVal,
    });
    onHoverCoord(sliceData.coords[col] ?? null);
  };

  return (
    <section
      className="rhi-panel glass-surface"
      aria-label={`${station.id} 3D vertical radar cross-section`}
    >
      <div className="rhi-header">
        <div className="rhi-title-group">
          <span className="rhi-title">
            <Layers size={13} className="accent" aria-hidden="true" />
            <strong>3D Slice · {station.id}</strong>
          </span>
          <span className="micro-badge">
            {sliceData.tiltCount} tilts · {sliceData.minElevDeg.toFixed(1)}°–
            {sliceData.maxElevDeg.toFixed(1)}°
          </span>
        </div>

        <div className="rhi-header-actions">
          <div className="rhi-moment-tabs" role="group" aria-label="Cross-section radar moment">
            {RHI_MOMENTS.map((m) => (
              <button
                key={m}
                type="button"
                className={`rhi-m-btn ${moment === m ? 'is-active' : ''}`}
                onClick={() => onChangeMoment(m)}
                aria-pressed={moment === m}
              >
                {m === 'RHO' ? 'CC' : m}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="rhi-action-pill"
            onClick={() => setCeilingOverride(effectiveCeilingKm <= 10 ? 'high' : 'low')}
            title="Toggle vertical altitude ceiling between shallow (26k ft / 8 km) and deep convective (60k ft / 18 km)"
          >
            <span>
              {units.distance === 'mi'
                ? effectiveCeilingKm <= 10
                  ? '26k ft'
                  : '60k ft'
                : `${effectiveCeilingKm} km`}
            </span>
          </button>
          <button
            type="button"
            className="rhi-action-pill"
            onClick={onAutoSliceCore}
            title="Re-center slice through strongest reflectivity core"
          >
            <Sparkles size={11} aria-hidden="true" />
            <span>Auto Core</span>
          </button>
          <button
            type="button"
            className="rhi-action-pill"
            onClick={onRedraw}
            title="Draw a new A → B cross-section line on the map"
          >
            <Crosshair size={11} aria-hidden="true" />
            <span>New Line</span>
          </button>
          <button
            type="button"
            className="icon-mini-btn"
            onClick={onClose}
            aria-label="Close vertical cross-section panel"
            title="Close 3D Slice (Esc)"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="rhi-stats-row">
        {activeHover ? (
          <>
            <span className="rhi-stat-strong">
              Alt{' '}
              {units.distance === 'mi'
                ? `${(activeHover.altKm * KM_TO_KFT).toFixed(1)} kft`
                : `${activeHover.altKm.toFixed(1)} km`}
            </span>
            {hoverGroundKm !== null && (
              <span>
                Elev{' '}
                {units.distance === 'mi'
                  ? `${(hoverGroundKm * KM_TO_KFT).toFixed(1)} kft`
                  : `${hoverGroundKm.toFixed(1)} km`}
              </span>
            )}
            <span>
              Dist{' '}
              {units.distance === 'mi'
                ? `${(activeHover.distKm * KM_TO_MI).toFixed(1)} mi`
                : `${activeHover.distKm.toFixed(1)} km`}
            </span>
            <span className="rhi-stat-val">{formatVal(activeHover.value)}</span>
          </>
        ) : (
          <>
            {echoTopStr && (
              <span>
                Echo Top <strong>{echoTopStr}</strong>
              </span>
            )}
            {sliceData.peakValue !== null && (
              <span>
                Peak <strong className="rhi-stat-val">{formatVal(sliceData.peakValue)}</strong>
                {peakAltStr ? ` @ ${peakAltStr}` : ''}
              </span>
            )}
            {maxTerrainStr && (
              <span>
                Ridge <strong className="rhi-stat-terrain">{maxTerrainStr}</strong>
              </span>
            )}
            <span>
              Span{' '}
              <strong>
                {units.distance === 'mi'
                  ? `${(sliceData.lengthKm * KM_TO_MI).toFixed(0)} mi`
                  : `${sliceData.lengthKm.toFixed(0)} km`}
              </strong>
            </span>
          </>
        )}
      </div>

      <div className="rhi-canvas-wrap">
        <canvas
          ref={canvasRef}
          className="rhi-canvas"
          role="img"
          aria-label={`Vertical radar cross-section of ${spec.label} across ${station.id} from point A to point B`}
          onPointerMove={handlePointerMove}
          onPointerLeave={() => {
            setHoverInfo(null);
            onHoverCoord(null);
          }}
        />
      </div>
    </section>
  );
}
