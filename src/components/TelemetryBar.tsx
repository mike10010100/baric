import { formatWaveHeight } from '../providers/marine';
import { describeRadarCoverageAt } from '../providers/registry';
import { describeDewpointComfort } from '../providers/temperature';
import { WIND_ALTITUDES, formatPressure, formatWindCompass } from '../providers/wind';
import { formatTempDeg, formatTempWithUnit, formatWindSpeedKmh } from '../utils/units';
import type { CompositeMode, CursorTelemetry, PrecipType, UnitPreferences } from '../types/radar';

interface TelemetryBarProps {
  telemetry: CursorTelemetry | null;
  units: UnitPreferences;
  proMode: boolean;
  winterPrecip: boolean;
  compositeMode?: CompositeMode;
}

const PRECIP_LABEL: Record<PrecipType, string> = {
  rain: 'Rain',
  snow: 'Snow',
  mix: 'Wintry Mix',
  ice: 'Freezing Rain',
};

function fmtMomentVal(
  moment: string | undefined,
  value: number | null | undefined,
  unit: string | undefined,
): string {
  if (value == null) return 'No echo';
  const signed = (moment === 'VEL' || moment === 'SRV') && value > 0 ? '+' : '';
  const formatted = moment === 'RHO' ? value.toFixed(2) : value.toFixed(1);
  return `${signed}${formatted} ${unit ?? ''}`.trim();
}

function formatAqTelemetry(telemetry: CursorTelemetry): string | null {
  if (telemetry.airQualityAqi != null) {
    const pm =
      telemetry.airQualityPm25 != null ? ` · PM2.5 ${telemetry.airQualityPm25.toFixed(1)}` : '';
    return `AQI ${Math.round(telemetry.airQualityAqi)}${pm}`;
  }
  if (telemetry.airQualityUv != null) {
    return `UV ${telemetry.airQualityUv.toFixed(1)}`;
  }
  return null;
}

function formatAccumTelemetry(telemetry: CursorTelemetry, units: UnitPreferences): string | null {
  if (telemetry.accumSnowDepthM != null && telemetry.accumSnowDepthM >= 0.005) {
    const val =
      units.distance === 'mi'
        ? `${(telemetry.accumSnowDepthM * 39.3701).toFixed(1)}"`
        : `${(telemetry.accumSnowDepthM * 100).toFixed(1)} cm`;
    return `Snow ${val}`;
  }
  const mm = telemetry.accumRain24Mm ?? telemetry.accumRain72Mm;
  if (mm != null && mm >= 0.2) {
    const lbl = telemetry.accumRain24Mm != null ? '24h Rain' : '72h Rain';
    const val = units.distance === 'mi' ? `${(mm / 25.4).toFixed(2)}"` : `${mm.toFixed(1)} mm`;
    return `${lbl} ${val}`;
  }
  return null;
}

export function TelemetryBar({
  telemetry,
  units,
  proMode,
  winterPrecip,
  compositeMode = 'unified',
}: TelemetryBarProps) {
  if (!telemetry) return null;

  const hasWind = telemetry.windSpeedKmh != null && telemetry.windDirectionDeg != null;
  const hasPressure = telemetry.pressureHpa != null;
  const hasWaves = telemetry.waveHeightM != null;
  const hasBuoy = Boolean(telemetry.buoyId);
  const hasTemp = telemetry.tempC != null;
  const hasDewpoint = telemetry.dewpointC != null;
  const aqReadout = formatAqTelemetry(telemetry);
  const accumReadout = formatAccumTelemetry(telemetry, units);

  // In default mode, show telemetry when hovering active precipitation OR when Wind / Isobars / Temp / Dew Pt / Waves / Buoy / AQI / Accum is active
  if (
    !proMode &&
    telemetry.compositeDbz == null &&
    !hasWind &&
    !hasPressure &&
    !hasWaves &&
    !hasBuoy &&
    !hasTemp &&
    !hasDewpoint &&
    !aqReadout &&
    !accumReadout
  ) {
    return null;
  }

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
          const sfcStr = formatWindSpeedKmh(kmh, units);
          const sfcDir = formatWindCompass(telemetry.windDirectionDeg!);
          const jetKt = Math.round(telemetry.windUpperSpeedKmh! * 0.539957);
          const jetDir = formatWindCompass(telemetry.windUpperDirectionDeg!);
          return `SFC ${sfcStr} ${sfcDir} · JET ${jetKt} kt ${jetDir}`;
        }
        const speedStr =
          telemetry.windAltitude === '250hPa' || telemetry.windAltitude === '850hPa'
            ? `${Math.round(kmh * 0.539957)} kt`
            : formatWindSpeedKmh(kmh, units);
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

  const pressureReadout = hasPressure ? formatPressure(telemetry.pressureHpa!, units) : null;
  const tempReadout = hasTemp ? `Temp ${formatTempWithUnit(telemetry.tempC!, units)}` : null;
  const dewpointReadout = hasDewpoint
    ? `Dew Pt ${formatTempWithUnit(telemetry.dewpointC!, units)} · ${describeDewpointComfort(telemetry.dewpointC!).label}`
    : null;

  const buoyReadout = hasBuoy
    ? (() => {
        const parts = [`Buoy ${telemetry.buoyId}`];
        if (telemetry.buoyWaterTempC != null) {
          parts.push(`Water ${formatTempDeg(telemetry.buoyWaterTempC, units)}`);
        }
        return parts.join(' · ');
      })()
    : null;

  const waveReadout = hasWaves
    ? (() => {
        const parts: string[] = [formatWaveHeight(telemetry.waveHeightM!, units)];
        if (telemetry.wavePeriodS != null && telemetry.wavePeriodS > 0) {
          parts.push(`${telemetry.wavePeriodS.toFixed(1)}s`);
        }
        if (telemetry.waveDirDeg != null) {
          parts.push(formatWindCompass(telemetry.waveDirDeg));
        }
        return `Waves ${parts.join(' · ')}`;
      })()
    : null;

  // Single-site Level II polar readout (supports Dual-Pane side-by-side moments + SRV)
  if (telemetry.stationId && telemetry.rangeKm !== undefined) {
    const m1Label = telemetry.moment === 'RHO' ? 'CC' : telemetry.moment;
    const valStr = fmtMomentVal(telemetry.moment, telemetry.value, telemetry.unit);
    const hasSecondary = Boolean(telemetry.secondaryMoment);
    const m2Label = telemetry.secondaryMoment === 'RHO' ? 'CC' : telemetry.secondaryMoment;
    const val2Str = hasSecondary
      ? fmtMomentVal(telemetry.secondaryMoment, telemetry.secondaryValue, telemetry.secondaryUnit)
      : null;
    const rangeStr =
      units.distance === 'mi'
        ? `${(telemetry.rangeKm * 0.621371).toFixed(1)} mi`
        : `${telemetry.rangeKm.toFixed(1)} km`;
    const beamStr =
      units.distance === 'mi'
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
        {tempReadout && <span className="tel-temp">{tempReadout}</span>}
        {dewpointReadout && <span className="tel-buoy">{dewpointReadout}</span>}
        {aqReadout && <span className="tel-aq">{aqReadout}</span>}
        {accumReadout && <span className="tel-waves">{accumReadout}</span>}
        {buoyReadout && <span className="tel-buoy">{buoyReadout}</span>}
        {waveReadout && <span className="tel-waves">{waveReadout}</span>}
        {pressureReadout && <span className="tel-pressure">{pressureReadout}</span>}
        <span className="tel-coords">
          {latStr}, {lonStr}
        </span>
      </div>
    );
  }

  const ptype = telemetry.compositePrecipType ?? 'rain';
  const coverage = describeRadarCoverageAt(telemetry.lat, telemetry.lon, compositeMode);
  const echoTopReadout =
    telemetry.echoTopKft != null && telemetry.echoTopKft >= 1.5
      ? (() => {
          const val =
            units.distance === 'mi'
              ? `${telemetry.echoTopKft.toFixed(1)} kft`
              : `${(telemetry.echoTopKft * 0.3048).toFixed(1)} km`;
          return telemetry.echoTopSource === 'estimated' ? `Est. Top ~${val}` : `Echo Top ${val}`;
        })()
      : null;

  return (
    <div className="telemetry-pill glass-pill" aria-live="off">
      {telemetry.compositeDbz != null && (
        <span
          className={`tel-value ${winterPrecip ? `is-${ptype}` : ''}`}
          title={`Precipitation source: ${coverage.agency} (${coverage.resolution})`}
        >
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
      {tempReadout && (
        <span
          className="tel-temp"
          title="2 m Surface Air Temperature (Open-Meteo high-resolution local model)"
        >
          {tempReadout}
        </span>
      )}
      {dewpointReadout && (
        <span
          className="tel-buoy"
          title="2 m Surface Dew Point & human comfort tier (Open-Meteo high-resolution local model)"
        >
          {dewpointReadout}
        </span>
      )}
      {aqReadout && (
        <span
          className="tel-aq"
          title="Live Air Quality (US EPA AQI / PM2.5) or UV Index (Open-Meteo Air Quality)"
        >
          {aqReadout}
        </span>
      )}
      {accumReadout && (
        <span
          className="tel-waves"
          title="Observed 24h / 72h Precipitation Accumulation (QPE) or Ground Snow Depth"
        >
          {accumReadout}
        </span>
      )}
      {buoyReadout && (
        <span
          className="tel-buoy"
          title="Live measured NOAA NDBC ocean / Great Lakes buoy observation — click for full details"
        >
          {buoyReadout}
        </span>
      )}
      {waveReadout && (
        <span
          className="tel-waves"
          title={
            hasBuoy
              ? 'Measured NOAA NDBC buoy wave height, period, and direction'
              : 'Significant Wave Height, mean period, and wave FROM direction (Open-Meteo Marine)'
          }
        >
          {waveReadout}
        </span>
      )}
      {pressureReadout && <span className="tel-pressure">{pressureReadout}</span>}
      {(proMode || telemetry.compositeDbz != null) && (
        <span
          className="tel-source"
          title={`Active radar/satellite coverage: ${coverage.resolution}`}
        >
          {coverage.agency}
        </span>
      )}
      <span className="tel-coords">
        {latStr}, {lonStr}
      </span>
    </div>
  );
}
