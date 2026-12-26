import { useEffect, useState } from 'react';
import { Sun, Wind } from 'lucide-react';
import {
  POLLUTANT_LABELS,
  classifyUsAqi,
  classifyUvIndex,
  fetchPointAirQuality,
  formatPollutantAmount,
} from '../../providers/airQuality';
import type {
  AirPollutantReading,
  PointAirQuality,
  PointWeather,
  UnitPreferences,
} from '../../types/radar';
import { fmtRelativeTime } from '../alerts/alertFormatters';
import { fmtDist } from './locationFormatters';

interface LocationAirQualityCardProps {
  weather: PointWeather;
  units: UnitPreferences;
  nowMs: number;
}

const AT_MONITOR_MAX_KM = 0.2;

function describeMonitorDistance(distanceKm: number, units: UnitPreferences): string {
  if (distanceKm <= AT_MONITOR_MAX_KM) return 'at this monitor';
  const oneUnitKm = units.distance === 'mi' ? 1.609 : 1;
  return distanceKm < oneUnitKm ? `under 1 ${units.distance}` : fmtDist(distanceKm, units);
}

function describeReadingSource(
  reading: AirPollutantReading,
  units: UnitPreferences,
  nowMs: number,
): string {
  if (!reading.monitor) return 'Regional model estimate';
  const dist = describeMonitorDistance(reading.monitor.distanceKm, units);
  return `${reading.monitor.siteName} · ${dist} · ${fmtRelativeTime(reading.monitor.timeMs, nowMs)}`;
}

function formatAqiSubtitle(aq: PointAirQuality, units: UnitPreferences): string {
  const dom = aq.readings?.find((r) => r.pollutant === aq.dominantPollutant);
  if (dom?.monitor) {
    return `${POLLUTANT_LABELS[dom.pollutant]} · ${describeMonitorDistance(dom.monitor.distanceKm, units)}`;
  }
  if (aq.pm25 !== null) return `PM2.5 ${formatPollutantAmount('pm25', aq.pm25)}`;
  return aq.source === 'measured' ? 'EPA AirNow monitor' : 'Model estimate';
}

function AirQualityReadingsBreakdown({
  aq,
  readings,
  units,
  nowMs,
}: {
  aq: PointAirQuality;
  readings: AirPollutantReading[];
  units: UnitPreferences;
  nowMs: number;
}) {
  if (readings.length === 0) return null;
  return (
    <details className="aq-breakdown">
      <summary className="aq-breakdown-summary">
        Pollutants (PM2.5, Ozone, PM10) · {aq.source === 'measured' ? 'EPA AirNow' : 'CAMS Model'}
      </summary>
      <table className="aq-readings-table">
        <thead>
          <tr>
            <th scope="col">Pollutant</th>
            <th scope="col">AQI</th>
            <th scope="col">1-hr amt</th>
          </tr>
        </thead>
        <tbody>
          {readings.map((r) => (
            <tr key={r.pollutant}>
              <th scope="row">
                {POLLUTANT_LABELS[r.pollutant]}
                <span className="aq-reading-src">{describeReadingSource(r, units, nowMs)}</span>
              </th>
              <td>{r.aqi}</td>
              <td>{formatPollutantAmount(r.pollutant, r.concentration)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="aq-readings-note">
        AQI averages several hours, so it can differ from the 1-hour amount.{' '}
        {aq.modelPeak24hAqi != null && `Model 24h peak: AQI ${aq.modelPeak24hAqi}. `}
        Monitors: EPA AirNow (preliminary). Model: CAMS via Open-Meteo.
      </p>
    </details>
  );
}

function AirQualityMetricPill({ aq, units }: { aq: PointAirQuality; units: UnitPreferences }) {
  if (aq.usAqi === null) return null;
  const aqiCat = classifyUsAqi(aq.usAqi);
  return (
    <div className="aq-pill-box">
      <span className="aq-lbl">
        <Wind size={11} aria-hidden="true" /> US AQI
        {aq.source && (
          <span className={`aq-src-tag is-${aq.source}`}>
            {aq.source === 'measured' ? 'Measured' : 'Modeled'}
          </span>
        )}
      </span>
      <span className="aq-val-row">
        <span className="aq-dot" style={{ background: aqiCat.color }} aria-hidden="true" />
        <strong>{Math.round(aq.usAqi)}</strong>
        <span className="aq-cat">{aqiCat.shortLabel}</span>
      </span>
      <span className="aq-sub">{formatAqiSubtitle(aq, units)}</span>
    </div>
  );
}

function UvMetricPill({ aq }: { aq: PointAirQuality }) {
  const uvTarget = aq.uvMaxToday ?? aq.uvIndex;
  if (uvTarget === null) return null;
  const uvCat = classifyUvIndex(uvTarget);
  return (
    <div className="aq-pill-box">
      <span className="aq-lbl">
        <Sun size={11} aria-hidden="true" /> UV Index
      </span>
      <span className="aq-val-row">
        <span className="aq-dot" style={{ background: uvCat.color }} aria-hidden="true" />
        <strong>{aq.uvIndex !== null ? aq.uvIndex.toFixed(1) : '—'}</strong>
        <span className="aq-cat">{uvCat.shortLabel}</span>
      </span>
      {aq.uvMaxToday !== null && (
        <span className="aq-sub">Peak today {aq.uvMaxToday.toFixed(1)}</span>
      )}
    </div>
  );
}

export function LocationAirQualityCard({ weather, units, nowMs }: LocationAirQualityCardProps) {
  const locKey = `${weather.lat.toFixed(2)},${weather.lon.toFixed(2)}`;
  const [state, setState] = useState<{ key: string; data: PointAirQuality | null }>({
    key: '',
    data: null,
  });

  useEffect(() => {
    const ctrl = new AbortController();
    void fetchPointAirQuality(weather.lat, weather.lon, ctrl.signal).then((data) => {
      if (!ctrl.signal.aborted) {
        setState({ key: locKey, data });
      }
    });
    return () => ctrl.abort();
  }, [weather.lat, weather.lon, locKey]);

  const aq = state.key === locKey ? state.data : null;
  if (!aq || (aq.usAqi === null && aq.uvIndex === null)) return null;

  return (
    <div className="aq-card-wrap" aria-label="Air quality and UV index">
      <div className="aq-strip">
        <AirQualityMetricPill aq={aq} units={units} />
        <UvMetricPill aq={aq} />
        {aq.dust !== null && aq.dust >= 40 && (
          <div className="aq-pill-box">
            <span className="aq-lbl">Dust</span>
            <span className="aq-val-row">
              <strong>{Math.round(aq.dust)}</strong>
              <span className="aq-cat">µg/m³</span>
            </span>
          </div>
        )}
      </div>

      <AirQualityReadingsBreakdown
        aq={aq}
        readings={aq.readings ?? []}
        units={units}
        nowMs={nowMs}
      />
    </div>
  );
}
