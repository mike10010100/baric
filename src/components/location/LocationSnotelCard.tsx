import { useEffect, useState } from 'react';
import { Mountain } from 'lucide-react';
import type { PointWeather, SnotelObservation, UnitPreferences } from '../../types/radar';
import { fmtDist, fmtTemp } from './locationFormatters';

interface LocationSnotelCardProps {
  weather: PointWeather;
  selectedSnotel: SnotelObservation | null;
  units: UnitPreferences;
}

interface ResolvedSnotelState {
  key: string;
  obs: SnotelObservation | null;
  distanceKm: number;
}

function isWithinSnotelBbox(lat: number, lon: number): boolean {
  const inWestConus = lat >= 31.2 && lat <= 49.2 && lon >= -125.0 && lon <= -102.0;
  const inAlaska = lat >= 54.0 && lat <= 71.5 && lon >= -169.0 && lon <= -129.0;
  return inWestConus || inAlaska;
}

function fmtElev(ft: number, units: UnitPreferences): string {
  if (!Number.isFinite(ft)) return '—';
  return units.distance === 'km'
    ? `${Math.round(ft * 0.3048).toLocaleString()} m`
    : `${Math.round(ft).toLocaleString()} ft`;
}

function fmtDepth(inches: number | null, units: UnitPreferences): string {
  if (inches == null || !Number.isFinite(inches)) return '—';
  return units.distance === 'km' ? `${Math.round(inches * 2.54)} cm` : `${Math.round(inches)}"`;
}

function fmtSwe(inches: number | null, units: UnitPreferences): string {
  if (inches == null || !Number.isFinite(inches)) return '—';
  return units.distance === 'km' ? `${Math.round(inches * 25.4)} mm` : `${inches.toFixed(1)}"`;
}

function fmtDelta(deltaIn: number | null, units: UnitPreferences): string | null {
  if (deltaIn == null || !Number.isFinite(deltaIn)) return null;
  if (units.distance === 'km') {
    const cm = Math.round(deltaIn * 2.54);
    if (cm === 0) return '0 cm';
    return `${cm > 0 ? '+' : ''}${cm} cm`;
  }
  const r = Math.round(deltaIn);
  if (r === 0) return '0"';
  return `${r > 0 ? '+' : ''}${r}"`;
}

function fmtSweDelta(deltaIn: number | null, units: UnitPreferences): string | null {
  if (deltaIn == null || !Number.isFinite(deltaIn) || Math.abs(deltaIn) < 0.05) return null;
  if (units.distance === 'km') {
    const mm = Math.round(deltaIn * 25.4);
    if (mm === 0) return null;
    return `${mm > 0 ? '+' : ''}${mm} mm 24h`;
  }
  return `${deltaIn > 0 ? '+' : ''}${deltaIn.toFixed(1)}" 24h`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtPeakText(obs: SnotelObservation, units: UnitPreferences): string {
  if (obs.medianPeakSweIn == null) return '—';
  const val = fmtSwe(obs.medianPeakSweIn, units);
  if (
    obs.medianPeakMonth != null &&
    obs.medianPeakDay != null &&
    obs.medianPeakMonth >= 1 &&
    obs.medianPeakMonth <= 12
  ) {
    return `${val} · ${MONTHS[obs.medianPeakMonth - 1]} ${Math.round(obs.medianPeakDay)}`;
  }
  return val;
}

function pctColor(pct: number | null): string {
  if (pct == null) return '#38bdf8';
  if (pct < 50) return '#ef4444';
  if (pct < 80) return '#f97316';
  if (pct < 95) return '#eab308';
  if (pct < 115) return '#22c55e';
  if (pct < 140) return '#38bdf8';
  return '#a855f7';
}

function SnotelMiniHistoryBars(props: { obs: SnotelObservation; units: UnitPreferences }) {
  const { obs, units } = props;
  const pts = obs.dailyHistory.slice(-7);
  if (pts.length < 2) return null;
  const maxDepth = Math.max(1, ...pts.map((p) => p.snowDepthIn ?? 0));
  if (pts.every((p) => (p.snowDepthIn ?? 0) <= 0)) return null;

  return (
    <div className="snotel-history-strip" aria-label="7-day SNOTEL snow depth trend">
      <div className="snotel-history-head">
        <span>7-Day Snow Depth</span>
        <span>
          {fmtDepth(pts[0].snowDepthIn, units)} → {fmtDepth(pts[pts.length - 1].snowDepthIn, units)}
        </span>
      </div>
      <div className="snotel-history-bars" aria-hidden="true">
        {pts.map((p) => {
          const d = p.snowDepthIn ?? 0;
          const pct = Math.max(8, Math.round((d / maxDepth) * 100));
          const shortDate = p.date.slice(5);
          return (
            <div
              key={p.date}
              className="snotel-bar-col"
              title={`${p.date}: ${fmtDepth(p.snowDepthIn, units)}`}
            >
              <div className="snotel-bar-track">
                <div className="snotel-bar-fill" style={{ height: `${pct}%` }} />
              </div>
              <span className="snotel-bar-lbl">{shortDate}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function useResolvedSnotel(
  lat: number,
  lon: number,
  selectedSnotel: SnotelObservation | null,
): { obs: SnotelObservation | null; distanceKm: number } {
  const locKey = selectedSnotel
    ? `sel:${selectedSnotel.triplet}`
    : `pt:${lat.toFixed(3)},${lon.toFixed(3)}`;

  const [fetched, setFetched] = useState<ResolvedSnotelState>({
    key: '',
    obs: null,
    distanceKm: 0,
  });

  useEffect(() => {
    if (!selectedSnotel && !isWithinSnotelBbox(lat, lon)) return undefined;
    const ctrl = new AbortController();
    let active = true;

    void import('../../providers/snotel')
      .then(async (mod) => {
        if (selectedSnotel) {
          const detailed = await mod.fetchSnotelStationDetail(selectedSnotel, ctrl.signal);
          if (active && !ctrl.signal.aborted && detailed) {
            setFetched({ key: locKey, obs: detailed, distanceKm: 0 });
          }
          return;
        }
        const nearest = await mod.fetchNearestSnotelObservation(lat, lon, 45, ctrl.signal);
        if (active && !ctrl.signal.aborted) {
          setFetched({
            key: locKey,
            obs: nearest?.obs ?? null,
            distanceKm: nearest?.distanceKm ?? 0,
          });
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [locKey, selectedSnotel, lat, lon]);

  return {
    obs: fetched.key === locKey ? (fetched.obs ?? selectedSnotel) : selectedSnotel,
    distanceKm: fetched.key === locKey ? fetched.distanceKm : 0,
  };
}

function buildDepthSubline(obs: SnotelObservation, units: UnitPreferences): string {
  const parts = [
    fmtDelta(obs.snowDepth24hDeltaIn, units),
    fmtDelta(obs.snowDepth72hDeltaIn, units),
  ];
  const labeled = [parts[0] ? `${parts[0]} 24h` : null, parts[1] ? `${parts[1]} 72h` : null].filter(
    Boolean,
  );
  return labeled.length > 0 ? labeled.join(' · ') : 'Snow pillow depth';
}

export function LocationSnotelCard(props: LocationSnotelCardProps) {
  const { weather, selectedSnotel, units } = props;
  const { obs, distanceKm } = useResolvedSnotel(weather.lat, weather.lon, selectedSnotel);
  if (!obs) return null;

  const depthSub = buildDepthSubline(obs, units);
  const sweDelta = fmtSweDelta(obs.swe24hDeltaIn, units);
  const sweSub = [
    obs.sweMedianIn != null ? `Med ${fmtSwe(obs.sweMedianIn, units)}` : null,
    sweDelta,
  ]
    .filter(Boolean)
    .join(' · ');
  const tempC = obs.tempF != null ? ((obs.tempF - 32) * 5) / 9 : null;
  const badgeColor = pctColor(obs.swePctMedian);

  return (
    <div className="snotel-card" aria-label={`USDA SNOTEL snowpack telemetry for ${obs.name}`}>
      <div className="snotel-card-head">
        <span className="snotel-card-title">
          <Mountain size={13} aria-hidden="true" />
          <strong>
            SNOTEL · {obs.name} ({obs.state})
          </strong>
        </span>
        {obs.swePctMedian != null && (
          <span
            className="snotel-pct-pill"
            style={{ borderColor: badgeColor, color: badgeColor }}
            title="Current Snow Water Equivalent as a percentage of the 1991–2020 daily median"
          >
            {obs.swePctMedian}% median
          </span>
        )}
      </div>

      <div className="snotel-card-sub">
        <span>Elev {fmtElev(obs.elevationFt, units)}</span>
        {distanceKm >= 1.5 && <span>· {fmtDist(distanceKm, units)} away</span>}
        {obs.observedAt && <span>· Obs {obs.observedAt}</span>}
      </div>

      <div className="snotel-stats-grid">
        <div className="snotel-stat">
          <span className="snotel-stat-lbl">Snow Depth</span>
          <strong className="snotel-stat-val">{fmtDepth(obs.snowDepthIn, units)}</strong>
          <span className="snotel-stat-sub">{depthSub}</span>
        </div>

        <div className="snotel-stat">
          <span className="snotel-stat-lbl">Snow Water (SWE)</span>
          <strong className="snotel-stat-val">{fmtSwe(obs.sweIn, units)}</strong>
          {sweSub && <span className="snotel-stat-sub">{sweSub}</span>}
        </div>

        <div className="snotel-stat">
          <span className="snotel-stat-lbl">Typical Peak</span>
          <strong className="snotel-stat-val">{fmtPeakText(obs, units)}</strong>
          <span className="snotel-stat-sub">1991–2020 SWE peak</span>
        </div>

        <div className="snotel-stat">
          <span className="snotel-stat-lbl">Mountain Temp</span>
          <strong className="snotel-stat-val">{tempC != null ? fmtTemp(tempC, units) : '—'}</strong>
          <span className="snotel-stat-sub">Live pillow sensor</span>
        </div>
      </div>

      <SnotelMiniHistoryBars obs={obs} units={units} />

      <div className="snotel-attribution">USDA NRCS SNOTEL · Station #{obs.stationId}</div>
    </div>
  );
}
