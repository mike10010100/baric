import { WIND_ALTITUDES, formatPressure, formatWindCompass } from '../providers/wind';
import type { CursorTelemetry, PrecipType, UnitsSystem } from '../types/radar';

interface TelemetryBarProps {
  telemetry: CursorTelemetry | null;
  units: UnitsSystem;
  proMode: boolean;
  winterPrecip: boolean;
}

const PRECIP_LABEL: Record<PrecipType, string> = {
  rain: 'Rain',
  snow: 'Snow',
  mix: 'Wintry Mix',
  ice: 'Freezing Rain',
};

export function TelemetryBar({ telemetry, units, proMode, winterPrecip }: TelemetryBarProps) {
  if (!telemetry) return null;

  const hasWind = telemetry.windSpeedKmh != null && telemetry.windDirectionDeg != null;
  const hasPressure = telemetry.pressureHpa != null;

  // In default mode, show telemetry when hovering active precipitation OR when Wind / Isobars is active
  if (!proMode && telemetry.compositeDbz == null && !hasWind && !hasPressure) return null;

  const latStr = `${Math.abs(telemetry.lat).toFixed(3)}°${telemetry.lat >= 0 ? 'N' : 'S'}`;
  const lonStr = `${Math.abs(telemetry.lon).toFixed(3)}°${telemetry.lon >= 0 ? 'E' : 'W'}`;

  const windReadout = hasWind
    ? (() => {
        const kmh = telemetry.windSpeedKmh!;
        const speedStr =
          telemetry.windAltitude === '250hPa' || telemetry.windAltitude === '850hPa'
            ? `${Math.round(kmh * 0.539957)} kt`
            : units === 'imperial'
              ? `${Math.round(kmh * 0.621371)} mph`
              : `${Math.round(kmh)} km/h`;
        const dir = formatWindCompass(telemetry.windDirectionDeg!);
        const alt = telemetry.windAltitude
          ? WIND_ALTITUDES[telemetry.windAltitude].shortLabel
          : 'SFC';
        return `${speedStr} ${dir} · ${alt}`;
      })()
    : null;

  const pressureReadout = hasPressure
    ? formatPressure(telemetry.pressureHpa!, units)
    : null;

  // Single-site Level II polar readout
  if (telemetry.stationId && telemetry.rangeKm !== undefined) {
    const valStr =
      telemetry.value != null
        ? `${telemetry.moment === 'VEL' && telemetry.value > 0 ? '+' : ''}${
            telemetry.moment === 'RHO'
              ? telemetry.value.toFixed(2)
              : telemetry.value.toFixed(1)
          } ${telemetry.unit}`
        : 'No echo';
    const rangeStr =
      units === 'imperial'
        ? `${(telemetry.rangeKm * 0.621371).toFixed(1)} mi`
        : `${telemetry.rangeKm.toFixed(1)} km`;
    const beamStr =
      units === 'imperial'
        ? `${Math.round(telemetry.beamHeightFt ?? 0).toLocaleString()} ft`
        : `${Math.round(telemetry.beamHeightM ?? 0).toLocaleString()} m`;

    return (
      <div className="telemetry-pill glass-pill" aria-live="off">
        <span className="tel-strong">
          {telemetry.stationId} {telemetry.elevationDeg?.toFixed(1)}°
        </span>
        <span className="tel-value">{valStr}</span>
        <span>
          {rangeStr} @ {Math.round(telemetry.azimuthDeg ?? 0)}°
        </span>
        <span>Beam {beamStr}</span>
        {windReadout && <span className="tel-wind">{windReadout}</span>}
        {pressureReadout && <span className="tel-pressure">{pressureReadout}</span>}
        <span className="tel-coords">
          {latStr}, {lonStr}
        </span>
      </div>
    );
  }

  const ptype = telemetry.compositePrecipType ?? 'rain';

  return (
    <div className="telemetry-pill glass-pill" aria-live="off">
      {telemetry.compositeDbz != null && (
        <span className={`tel-value ${winterPrecip ? `is-${ptype}` : ''}`}>
          ~{telemetry.compositeDbz} dBZ
          {winterPrecip ? ` · ${PRECIP_LABEL[ptype]}` : ''}
        </span>
      )}
      {windReadout && <span className="tel-wind">Wind {windReadout}</span>}
      {pressureReadout && <span className="tel-pressure">{pressureReadout}</span>}
      <span className="tel-coords">
        {latStr}, {lonStr}
      </span>
    </div>
  );
}
