import { useMemo } from 'react';
import { ChevronRight, Layers } from 'lucide-react';
import type { AirColumnAnalysis24h } from '../providers/airColumnPhysics';
import { vectorFromSpeedAndFromDeg } from '../providers/steeringFlow';
import type { HourlyAirColumn, UnitsSystem } from '../types/radar';

const KMH_TO_KT = 0.5399568;

interface AirColumnCardProps {
  airColumn: HourlyAirColumn[];
  analysis: AirColumnAnalysis24h;
  elevationM?: number;
  units: UnitsSystem;
  open: boolean;
  onToggleOpen: (nextOpen: boolean) => void;
  selectedHourIdx: number;
  onSelectHourIdx: (idx: number) => void;
}

function fmtTemp(c: number, units: UnitsSystem): string {
  return units === 'imperial'
    ? `${Math.round((c * 9) / 5 + 32)}°`
    : `${Math.round(c)}°`;
}

function fmtFreezingLevel(
  freezingLevelM: number | null,
  elevationM: number | undefined,
  units: UnitsSystem,
): string {
  if (freezingLevelM == null || !Number.isFinite(freezingLevelM)) return '—';
  const elev = typeof elevationM === 'number' && Number.isFinite(elevationM) ? elevationM : 0;
  if (freezingLevelM <= elev + 40) return 'At surface';
  if (units === 'imperial') {
    const ft = Math.round((freezingLevelM * 3.28084) / 100) * 100;
    return `${ft.toLocaleString()} ft`;
  }
  return freezingLevelM >= 1000
    ? `${(freezingLevelM / 1000).toFixed(1)} km`
    : `${Math.round(freezingLevelM / 50) * 50} m`;
}

function fmtHourChip(isoTime: string, idx: number): string {
  if (idx === 0) return 'Now';
  const dt = new Date(isoTime);
  const hr = dt.getHours();
  if (!Number.isFinite(hr)) return `+${idx}h`;
  if (hr === 0) return '12a';
  if (hr < 12) return `${hr}a`;
  if (hr === 12) return '12p';
  return `${hr - 12}p`;
}

function segmentColorForLabel(fromLabel: string): string {
  if (fromLabel === 'SFC' || fromLabel === '925') return '#f43f5e';
  if (fromLabel === '850') return '#f59e0b';
  return '#38bdf8';
}

export function AirColumnCard(props: AirColumnCardProps) {
  const {
    airColumn,
    analysis,
    elevationM,
    units,
    open,
    onToggleOpen,
    selectedHourIdx,
    onSelectHourIdx,
  } = props;

  const safeIdx = Math.max(0, Math.min(airColumn.length - 1, selectedHourIdx));
  const col = airColumn[safeIdx];
  const metrics = analysis.hourlyMetrics[safeIdx];

  // Build crisp hour selector chips (Now, +3h, +6h, +12h, +18h, last, plus hazard peak if distinct)
  const hourChips = useMemo(() => {
    const last = airColumn.length - 1;
    const base = [0, 3, 6, 12, 18, last].filter((i) => i >= 0 && i <= last);
    const set = new Set<number>(base);
    if (analysis.hazard && analysis.hazard.peakHourIdx >= 0 && analysis.hazard.peakHourIdx <= last) {
      set.add(analysis.hazard.peakHourIdx);
    }
    return Array.from(set).sort((a, b) => a - b);
  }, [airColumn.length, analysis.hazard]);

  // Thermal profile temperature bounds across selected column (ensuring 0°C visibility near freezing)
  const thermalGeo = useMemo(() => {
    const W = 172;
    const H = 166;
    const padL = 26;
    const padR = 10;
    const padT = 15;
    const padB = 20;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    let minT = Infinity;
    let maxT = -Infinity;
    for (const lv of col.levels) {
      minT = Math.min(minT, lv.tempC, lv.dewpointC);
      maxT = Math.max(maxT, lv.tempC, lv.dewpointC);
    }
    if (!Number.isFinite(minT) || !Number.isFinite(maxT)) {
      minT = -25;
      maxT = 15;
    }
    // Always frame 0°C comfortably if any part of column is near freezing
    if (minT <= 8 && maxT >= -18) {
      minT = Math.min(minT, -6);
      maxT = Math.max(maxT, 6);
    }
    const padSpan = Math.max(4, (maxT - minT) * 0.14);
    minT = Math.floor((minT - padSpan) / 5) * 5;
    maxT = Math.ceil((maxT + padSpan) / 5) * 5;
    if (maxT - minT < 20) {
      minT -= 5;
      maxT += 5;
    }

    const pBottom = Math.max(1015, col.levels[0]?.pressureHpa ?? 1013);
    const pTop = 480;
    const logTop = Math.log(pTop);
    const logSpan = Math.log(pBottom) - logTop;

    const xOf = (tC: number) => padL + ((tC - minT) / (maxT - minT)) * plotW;
    const yOf = (pHpa: number) =>
      padT + ((Math.log(Math.max(pTop, Math.min(pBottom, pHpa))) - logTop) / logSpan) * plotH;

    const tPoints = col.levels.map((lv) => ({
      x: xOf(lv.tempC),
      y: yOf(lv.pressureHpa),
      lv,
    }));
    const tdPoints = col.levels.map((lv) => ({
      x: xOf(lv.dewpointC),
      y: yOf(lv.pressureHpa),
      lv,
    }));

    // Build Warm Nose fill polygon (region where T > 0°C aloft above freezing surface)
    let warmNosePolygon: string | null = null;
    const zeroX = xOf(0);
    const showZero = minT < 0 && maxT > 0;
    if (metrics.hasWarmNose && showZero) {
      const polyPts: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < col.levels.length - 1; i++) {
        const a = col.levels[i];
        const b = col.levels[i + 1];
        const ax = xOf(a.tempC);
        const ay = yOf(a.pressureHpa);
        const bx = xOf(b.tempC);
        const by = yOf(b.pressureHpa);

        if (a.tempC > 0 && polyPts.length === 0) {
          polyPts.push({ x: zeroX, y: ay });
          polyPts.push({ x: ax, y: ay });
        }
        if ((a.tempC <= 0 && b.tempC > 0) || (a.tempC > 0 && b.tempC <= 0)) {
          const frac = (0 - a.tempC) / (b.tempC - a.tempC);
          const cy = ay + (by - ay) * frac;
          if (a.tempC <= 0 && b.tempC > 0) {
            polyPts.push({ x: zeroX, y: cy });
            polyPts.push({ x: bx, y: by });
          } else {
            polyPts.push({ x: zeroX, y: cy });
          }
        } else if (a.tempC > 0 && b.tempC > 0) {
          polyPts.push({ x: bx, y: by });
        }
      }
      if (polyPts.length >= 3) {
        warmNosePolygon = polyPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      }
    }

    const midT = Math.round((minT + maxT) / 2);
    const xTicks = [minT, midT, maxT];

    return {
      W,
      H,
      padL,
      padR,
      padT,
      padB,
      plotW,
      plotH,
      minT,
      maxT,
      zeroX,
      showZero,
      tPoints,
      tdPoints,
      warmNosePolygon,
      xTicks,
    };
  }, [col, metrics.hasWarmNose]);

  // Hodograph geometry (SFC -> 500 hPa winds in kt + Bunkers RM dot)
  const hodoGeo = useMemo(() => {
    const size = 156;
    const cx = 78;
    const cy = 78;
    const maxR = 57;

    const pts = col.levels.map((lv) => {
      const vec = vectorFromSpeedAndFromDeg(lv.windSpeedKmh * KMH_TO_KT, lv.windDirDeg);
      return {
        uKt: vec.uMs,
        vKt: vec.vMs,
        spdKt: lv.windSpeedKmh * KMH_TO_KT,
        label: lv.label,
      };
    });

    let peakKt = 25;
    for (const p of pts) peakKt = Math.max(peakKt, Math.hypot(p.uKt, p.vKt));
    if (metrics.bunkersMotion) {
      peakKt = Math.max(peakKt, Math.hypot(metrics.bunkersMotion.uKt, metrics.bunkersMotion.vKt));
    }

    const maxRingKt = peakKt <= 38 ? 40 : peakKt <= 58 ? 60 : peakKt <= 88 ? 90 : 120;
    const ringStep = maxRingKt === 40 ? 20 : maxRingKt / 3;
    const rings =
      maxRingKt === 40 ? [20, 40] : [ringStep, ringStep * 2, maxRingKt];

    const scale = maxR / maxRingKt;
    const svgPts = pts.map((p) => ({
      ...p,
      x: cx + p.uKt * scale,
      y: cy - p.vKt * scale,
    }));

    const rmPt = metrics.bunkersMotion
      ? {
          x: cx + metrics.bunkersMotion.uKt * scale,
          y: cy - metrics.bunkersMotion.vKt * scale,
        }
      : null;

    return { size, cx, cy, maxR, maxRingKt, rings, scale, svgPts, rmPt };
  }, [col, metrics.bunkersMotion]);

  const summaryChip = useMemo(() => {
    if (analysis.hazard) return analysis.hazard.badge;
    if (metrics.bulkShear06Kt != null && metrics.srh03M2S2 != null) {
      return `${metrics.bulkShear06Kt} kt · ${metrics.srh03M2S2} SRH`;
    }
    return 'SFC–500 hPa';
  }, [analysis.hazard, metrics.bulkShear06Kt, metrics.srh03M2S2]);

  const sfcLv = col.levels[0];
  const topLv = col.levels[col.levels.length - 1];

  return (
    <details
      className="sounding-disclosure"
      open={open}
      onToggle={(e) => {
        const next = e.currentTarget.open;
        if (next !== open) onToggleOpen(next);
      }}
    >
      <summary className="sounding-summary">
        <span className="sounding-summary-left">
          <ChevronRight size={14} className="sounding-chevron" aria-hidden="true" />
          <Layers size={13} className="accent" aria-hidden="true" />
          <span className="sounding-summary-title">Air Column &amp; Sounding</span>
        </span>
        <span
          className={`sounding-summary-chip ${
            analysis.hazard ? `is-${analysis.hazard.severity}` : ''
          }`}
        >
          {summaryChip}
        </span>
      </summary>

      <div className="sounding-body">
        {/* Hour Scrubber Pills */}
        <div className="sounding-hour-row" role="group" aria-label="Sounding forecast hour">
          {hourChips.map((idx) => {
            const isPeakHazard = analysis.hazard?.peakHourIdx === idx;
            const active = idx === safeIdx;
            return (
              <button
                key={idx}
                type="button"
                className={`sounding-hour-btn ${active ? 'is-active' : ''} ${
                  isPeakHazard ? 'is-hazard' : ''
                }`}
                aria-pressed={active}
                onClick={() => onSelectHourIdx(idx)}
              >
                {fmtHourChip(airColumn[idx].time, idx)}
                {isPeakHazard && <span className="sounding-hour-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </div>

        {/* Dual Side-by-Side Inline SVGs: Thermal Profile (Log-P) + Hodograph */}
        <div className="sounding-svg-grid">
          {/* Left: Vertical Thermal Profile (Mini Skew-T / Log-P) */}
          <div className="sounding-plot-card">
            <div className="sounding-plot-title">
              <span>Thermal Profile</span>
              <span className="sounding-plot-sub">
                {fmtTemp(sfcLv.tempC, units)} → {fmtTemp(topLv.tempC, units)}
              </span>
            </div>
            <svg
              viewBox={`0 0 ${thermalGeo.W} ${thermalGeo.H}`}
              className="sounding-svg"
              role="img"
              aria-label={`Vertical thermal profile from ${sfcLv.label} (${fmtTemp(sfcLv.tempC, units)}) to ${topLv.label} hPa (${fmtTemp(topLv.tempC, units)})`}
            >
              {/* Pressure level horizontal gridlines & labels */}
              {thermalGeo.tPoints.map((pt) => (
                <g key={pt.lv.label}>
                  <line
                    x1={thermalGeo.padL}
                    x2={thermalGeo.W - thermalGeo.padR}
                    y1={pt.y}
                    y2={pt.y}
                    className="sounding-grid-line"
                  />
                  <text
                    x={thermalGeo.padL - 4}
                    y={pt.y + 3}
                    textAnchor="end"
                    className="sounding-axis-text"
                  >
                    {pt.lv.label}
                  </text>
                </g>
              ))}

              {/* Vertical 0°C / 32°F Freezing Isotherm */}
              {thermalGeo.showZero && (
                <g>
                  <line
                    x1={thermalGeo.zeroX}
                    x2={thermalGeo.zeroX}
                    y1={thermalGeo.padT}
                    y2={thermalGeo.padT + thermalGeo.plotH}
                    className="sounding-zero-line"
                  />
                  <text
                    x={thermalGeo.zeroX}
                    y={thermalGeo.padT - 3}
                    textAnchor="middle"
                    className="sounding-zero-label"
                  >
                    {units === 'imperial' ? '32°F' : '0°C'}
                  </text>
                </g>
              )}

              {/* Warm Nose Shading (above-freezing bulge aloft over freezing surface) */}
              {thermalGeo.warmNosePolygon && (
                <polygon points={thermalGeo.warmNosePolygon} className="sounding-warm-nose-fill" />
              )}

              {/* Dewpoint curve (Td) */}
              <polyline
                fill="none"
                points={thermalGeo.tdPoints
                  .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
                  .join(' ')}
                className="sounding-td-line"
              />
              {thermalGeo.tdPoints.map((p) => (
                <circle
                  key={`td-${p.lv.label}`}
                  cx={p.x}
                  cy={p.y}
                  r={2.2}
                  className="sounding-td-dot"
                />
              ))}

              {/* Temperature curve (T) */}
              <polyline
                fill="none"
                points={thermalGeo.tPoints
                  .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
                  .join(' ')}
                className="sounding-t-line"
              />
              {thermalGeo.tPoints.map((p) => (
                <circle
                  key={`t-${p.lv.label}`}
                  cx={p.x}
                  cy={p.y}
                  r={2.7}
                  className="sounding-t-dot"
                />
              ))}

              {/* X-Axis Temperature Ticks */}
              {thermalGeo.xTicks.map((tC, i) => {
                const tx =
                  thermalGeo.padL +
                  ((tC - thermalGeo.minT) / (thermalGeo.maxT - thermalGeo.minT)) *
                    thermalGeo.plotW;
                return (
                  <text
                    key={`xt-${i}`}
                    x={tx}
                    y={thermalGeo.H - 5}
                    textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}
                    className="sounding-axis-text"
                  >
                    {fmtTemp(tC, units)}
                  </text>
                );
              })}
            </svg>
          </div>

          {/* Right: Wind Hodograph */}
          <div className="sounding-plot-card">
            <div className="sounding-plot-title">
              <span>Hodograph</span>
              <span className="sounding-plot-sub">{hodoGeo.maxRingKt} kt</span>
            </div>
            <svg
              viewBox={`0 0 ${hodoGeo.size} ${hodoGeo.size}`}
              className="sounding-svg"
              role="img"
              aria-label={`Wind hodograph from surface to 500 hPa, 0 to 6 km bulk shear ${metrics.bulkShear06Kt ?? 0} knots`}
            >
              {/* Concentric speed rings (label inner rings cleanly along lower-left axis; outer max in header) */}
              {hodoGeo.rings.map((kt, idx) => (
                <g key={kt}>
                  <circle
                    cx={hodoGeo.cx}
                    cy={hodoGeo.cy}
                    r={kt * hodoGeo.scale}
                    className="sounding-hodo-ring"
                  />
                  {idx < hodoGeo.rings.length - 1 && (
                    <text
                      x={hodoGeo.cx - 3}
                      y={hodoGeo.cy + kt * hodoGeo.scale - 2}
                      textAnchor="end"
                      className="sounding-hodo-ring-lbl"
                    >
                      {Math.round(kt)}
                    </text>
                  )}
                </g>
              ))}

              {/* Cardinal crosshairs */}
              <line
                x1={hodoGeo.cx - hodoGeo.maxR}
                x2={hodoGeo.cx + hodoGeo.maxR}
                y1={hodoGeo.cy}
                y2={hodoGeo.cy}
                className="sounding-grid-line"
              />
              <line
                x1={hodoGeo.cx}
                x2={hodoGeo.cx}
                y1={hodoGeo.cy - hodoGeo.maxR}
                y2={hodoGeo.cy + hodoGeo.maxR}
                className="sounding-grid-line"
              />
              <text x={hodoGeo.cx} y={12} textAnchor="middle" className="sounding-cardinal-lbl">
                N
              </text>
              <text
                x={hodoGeo.size - 8}
                y={hodoGeo.cy + 3}
                textAnchor="end"
                className="sounding-cardinal-lbl"
              >
                E
              </text>
              <text
                x={hodoGeo.cx}
                y={hodoGeo.size - 5}
                textAnchor="middle"
                className="sounding-cardinal-lbl"
              >
                S
              </text>
              <text x={8} y={hodoGeo.cy + 3} textAnchor="start" className="sounding-cardinal-lbl">
                W
              </text>

              {/* Storm-relative dashed inflow vector from RM to SFC */}
              {hodoGeo.rmPt && hodoGeo.svgPts[0] && (
                <line
                  x1={hodoGeo.rmPt.x}
                  y1={hodoGeo.rmPt.y}
                  x2={hodoGeo.svgPts[0].x}
                  y2={hodoGeo.svgPts[0].y}
                  className="sounding-rm-link"
                />
              )}

              {/* Altitude-colored hodograph segments */}
              {hodoGeo.svgPts.slice(0, -1).map((p, idx) => {
                const next = hodoGeo.svgPts[idx + 1];
                return (
                  <line
                    key={`seg-${p.label}`}
                    x1={p.x}
                    y1={p.y}
                    x2={next.x}
                    y2={next.y}
                    stroke={segmentColorForLabel(p.label)}
                    strokeWidth={2.4}
                    strokeLinecap="round"
                  />
                );
              })}

              {/* Level nodes */}
              {hodoGeo.svgPts.map((p, idx) => (
                <circle
                  key={`node-${p.label}`}
                  cx={p.x}
                  cy={p.y}
                  r={idx === 0 || idx === hodoGeo.svgPts.length - 1 ? 2.8 : 2}
                  fill={segmentColorForLabel(p.label)}
                />
              ))}

              {/* Bunkers Storm Motion Dot */}
              {hodoGeo.rmPt && (
                <g>
                  <circle
                    cx={hodoGeo.rmPt.x}
                    cy={hodoGeo.rmPt.y}
                    r={4}
                    className="sounding-rm-dot"
                  />
                  <text
                    x={hodoGeo.rmPt.x + 6}
                    y={hodoGeo.rmPt.y + 3}
                    className="sounding-rm-lbl"
                  >
                    RM
                  </text>
                </g>
              )}
            </svg>
          </div>
        </div>

        {/* 4-Tile Vertical Kinematics & Thermodynamic Readouts */}
        <div className="sounding-stats-grid">
          <div className="sounding-stat-box">
            <span className="sounding-stat-lbl">0–3 km SRH</span>
            <strong className="sounding-stat-val">
              {metrics.srh03M2S2 != null ? `${metrics.srh03M2S2} m²/s²` : '—'}
            </strong>
            <span className="sounding-stat-sub">
              {metrics.srh01M2S2 != null ? `0–1 km: ${metrics.srh01M2S2}` : 'Low-level spin'}
            </span>
          </div>
          <div className="sounding-stat-box">
            <span className="sounding-stat-lbl">0–6 km Shear</span>
            <strong className="sounding-stat-val">
              {metrics.bulkShear06Kt != null ? `${metrics.bulkShear06Kt} kt` : '—'}
            </strong>
            <span className="sounding-stat-sub">
              {metrics.bunkersMotion
                ? `RM ${metrics.bunkersMotion.fromDeg}° · ${metrics.bunkersMotion.speedKt} kt`
                : 'SFC to 500 hPa'}
            </span>
          </div>
          <div className="sounding-stat-box">
            <span className="sounding-stat-lbl">7–5 Lapse</span>
            <strong className="sounding-stat-val">
              {metrics.lapseRate700500CPerKm != null
                ? `${metrics.lapseRate700500CPerKm.toFixed(1)} °C/km`
                : '—'}
            </strong>
            <span className="sounding-stat-sub">
              {metrics.capeJkg >= 10
                ? `CAPE ${Math.round(metrics.capeJkg).toLocaleString()} J/kg`
                : 'CAPE 0 J/kg'}
            </span>
          </div>
          <div className="sounding-stat-box">
            <span className="sounding-stat-lbl">Freezing Lvl</span>
            <strong className="sounding-stat-val">
              {fmtFreezingLevel(metrics.freezingLevelM, elevationM, units)}
            </strong>
            <span className="sounding-stat-sub">
              Wet-Bulb {fmtTemp(metrics.surfaceWetBulbC, units)}
            </span>
          </div>
        </div>

        <p className="sounding-legend-note">
          T (red) · Td (teal) · 0°C dashed · RM Bunkers motion · 925–500 hPa live column.
        </p>
      </div>
    </details>
  );
}
