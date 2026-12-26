import { useEffect, useState } from 'react';
import { CloudRain, Snowflake } from 'lucide-react';
import {
  fetchPointPrecipAccum,
  formatAccumRain,
  formatAccumSnow,
} from '../../providers/precipAccum';
import type { PointPrecipAccum, PointWeather, UnitPreferences } from '../../types/radar';

interface LocationAccumCardProps {
  weather: PointWeather;
  units: UnitPreferences;
}

export function LocationAccumCard({ weather, units }: LocationAccumCardProps) {
  const locKey = `${weather.lat.toFixed(2)},${weather.lon.toFixed(2)}`;
  const [state, setState] = useState<{ key: string; data: PointPrecipAccum | null }>({
    key: '',
    data: null,
  });

  useEffect(() => {
    const ctrl = new AbortController();
    void fetchPointPrecipAccum(weather.lat, weather.lon, ctrl.signal).then((data) => {
      if (!ctrl.signal.aborted) {
        setState({ key: locKey, data });
      }
    });
    return () => ctrl.abort();
  }, [weather.lat, weather.lon, locKey]);

  const accum = state.key === locKey ? state.data : null;
  if (!accum) return null;

  const hasRain = accum.rain24Mm >= 0.25 || accum.rain72Mm >= 0.5;
  const hasSnow = accum.snowDepthM >= 0.01;
  if (!hasRain && !hasSnow) return null;

  return (
    <div className="aq-strip" aria-label="Observed rainfall totals and snow depth">
      {hasRain && (
        <div className="aq-pill-box">
          <span className="aq-lbl">
            <CloudRain size={11} aria-hidden="true" /> Past Rain
          </span>
          <span className="aq-val-row">
            <strong>{formatAccumRain(accum.rain24Mm, units)}</strong>
            <span className="aq-cat">24h</span>
          </span>
          <span className="aq-sub">72h total {formatAccumRain(accum.rain72Mm, units)}</span>
        </div>
      )}

      {hasSnow && (
        <div className="aq-pill-box">
          <span className="aq-lbl">
            <Snowflake size={11} aria-hidden="true" /> Snow Depth
          </span>
          <span className="aq-val-row">
            <strong>{formatAccumSnow(accum.snowDepthM, units)}</strong>
            <span className="aq-cat">on ground</span>
          </span>
          <span className="aq-sub">Observed snowpack</span>
        </div>
      )}
    </div>
  );
}
