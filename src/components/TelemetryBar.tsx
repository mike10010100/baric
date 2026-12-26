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
        const isStacked =
          telemetry.windAltitude === 'stacked' &&
          telemetry.windUpperSpeedKmh != null &&
          telemetry.windUpperDirectionDeg != null;
        if (isStacked) {
          const sfcStr =
            units === 'imperial'
              ? `${Math.round(kmh * 0.621371)} mph`
              : `${Math.round(kmh)} km/h`;
          const sfcDir = formatWindCompass(telemetry.windDirectionDeg!);
          const jetKt = Math.round(telemetry.windUpperSpeedKmh! * 0.539957);
          const jetDir = formatWindCompass(telemetry.windUpperDirectionDeg!);
          return `SFC ${sfcStr} ${sfcDir} · JET ${jetKt} kt ${jetDir}`;
        }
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

  const shearReadout =
    telemetry.windAltitude === 'stacked' && telemetry.windShearKt != null
      ? `Shear ${telemetry.windShearKt} kt`
      : null;

  const pressureReadout = hasPressure
    ? formatPressure(telemetry.pressureHpa!, units)
    : null;

  // Single-site Level II polar readout (supports Dual-Pane side-by-side moments + SRV)
  if (telemetry.stationId && telemetry.rangeKm !== undefined) {
    const fmtMomentVal = (
      moment: string | undefined,
      value: number | null | undefined,
      unit: string | undefined,
    ) => {
      if (value == null) return 'No echo';
      const signed = (moment === 'VEL' || moment === 'SRV') && value > 0 ? '+' : '';
      const formatted = moment === 'RHO' ? value.toFixed(2) : value.toFixed(1);
      return `${signed}${formatted} ${unit ?? ''}`.trim();
    };
    const m1Label = telemetry.moment === 'RHO' ? 'CC' : telemetry.moment;
    const valStr = fmtMomentVal(telemetry.moment, telemetry.value, telemetry.unit);
    const hasSecondary = Boolean(telemetry.secondaryMoment);
    const m2Label =
      telemetry.secondaryMoment === 'RHO' ? 'CC' : telemetry.secondaryMoment;
    const val2Str = hasSecondary
      ? fmtMomentVal(
          telemetry.secondaryMoment,
          telemetry.secondaryValue,
          telemetry.secondaryUnit,
        )
      : null;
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
        <span className="tel-value">
          {hasSecondary && m1Label ? `${m1Label} ` : ''}
          {valStr}
        </span>
        {hasSecondary && val2Str && (
          <span className="tel-value">
            {m2Label} {val2Str}
          </span>
        )}
        <span>
          {rangeStr} @ {Math.round(telemetry.azimuthDeg ?? 0)}°
        </span>
        <span>Beam {beamStr} AGL</span>
        {windReadout && <span className="tel-wind">{windReadout}</span>}
        {pressureReadout && <span className="tel-pressure">{pressureReadout}</span>}
        <span className="tel-coords">
          {latStr}, {lonStr}
        </span>
      </div>
    );
  }

  const ptype = telemetry.compositePrecipType ?? 'rain';
  const echoTopReadout =
    telemetry.echoTopKft != null && telemetry.echoTopKft >= 1.5
      ? (() => {
          const val =
            units === 'imperial'
              ? `${telemetry.echoTopKft.toFixed(1)} kft`
              : `${(telemetry.echoTopKft * 0.3048).toFixed(1)} km`;
          return telemetry.echoTopSource === 'estimated'
            ? `Est. Top ~${val}`
            : `Echo Top ${val}`;
        })()
      : null;

  return (
    <div className="telemetry-pill glass-pill" aria-live="off">
      {telemetry.compositeDbz != null && (
        <span className={`tel-value ${winterPrecip ? `is-${ptype}` : ''}`}>
          ~{telemetry.compositeDbz} dBZ
          {winterPrecip ? ` · ${PRECIP_LABEL[ptype]}` : ''}
        </span>
      )}
      {echoTopReadout && (
        <span
          className={`tel-echotop ${telemetry.echoTopSource === 'estimated' ? 'is-est' : ''}`}
          title={
            telemetry.echoTopSource === 'estimated'
              ? 'Estimated storm-top height from reflectivity (outside measured NOAA Echo Tops coverage)'
              : 'Measured NOAA MRMS 18 dBZ Enhanced Echo Top altitude (MSL)'
          }
        >
          {telemetry.compositeDbz != null ? '· ' : ''}
          {echoTopReadout}
        </span>
      )}
      {windReadout && (
        <span className="tel-wind">
          {telemetry.windAltitude === 'stacked' ? windReadout : `Wind ${windReadout}`}
        </span>
      )}
      {shearReadout && (
        <span
          className="tel-shear"
          title="Bulk 0–9 km vector vertical wind shear between Surface (10 m) and Jet Stream (250 hPa)"
        >
          {shearReadout}
        </span>
      )}
      {pressureReadout && <span className="tel-pressure">{pressureReadout}</span>}
      <span className="tel-coords">
        {latStr}, {lonStr}
      </span>
    </div>
  );
}
