import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Crosshair,
  Globe2,
  MapPin,
  Radio,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Wind,
  X,
} from 'lucide-react';
import { RADAR_PALETTES, buildGradientCss } from '../data/palettes';
import { REGION_PRESETS } from '../data/regions';
import { RADAR_PROVIDERS } from '../providers/registry';
import { searchLocations } from '../providers/weather';
import { WIND_ALTITUDES } from '../providers/wind';
import type {
  ColorSchemePreference,
  PaletteId,
  RadarStation,
  RegionPreset,
  ResolvedTheme,
  SearchResult,
  UnitsSystem,
  WindAltitude,
} from '../types/radar';

interface TopBarProps {
  proMode: boolean;
  onTogglePro: () => void;
  statusLabel: string;
  isLoading: boolean;
  stations: RadarStation[];
  activeRegionId: string;
  onSelectRegion: (region: RegionPreset) => void;
  onSelectSearchResult: (result: SearchResult) => void;
  onLocateMe: () => void;
  hasUserLocation: boolean;
  locating: boolean;
  alertsCount: number;
  alertsEnabled: boolean;
  onToggleAlerts: () => void;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  onToggleWind: () => void;
  onCycleWindAltitude: () => void;
  colorSchemePref: ColorSchemePreference;
  resolvedTheme: ResolvedTheme;
  onChangeColorScheme: (pref: ColorSchemePreference) => void;
  units: UnitsSystem;
  onChangeUnits: (u: UnitsSystem) => void;
  palette: PaletteId;
  onChangePalette: (p: PaletteId) => void;
  radarOpacity: number;
  onChangeOpacity: (v: number) => void;
  smoothRadar: boolean;
  onToggleSmooth: () => void;
  liquidFlow: boolean;
  onToggleLiquidFlow: () => void;
  stormBloom: boolean;
  onToggleStormBloom: () => void;
}

export function TopBar(props: TopBarProps) {
  const {
    proMode,
    onTogglePro,
    statusLabel,
    isLoading,
    stations,
    activeRegionId,
    onSelectRegion,
    onSelectSearchResult,
    onLocateMe,
    hasUserLocation,
    locating,
    alertsCount,
    alertsEnabled,
    onToggleAlerts,
    windEnabled,
    windAltitude,
    onToggleWind,
    onCycleWindAltitude,
    colorSchemePref,
    resolvedTheme,
    onChangeColorScheme,
    units,
    onChangeUnits,
    palette,
    onChangePalette,
    radarOpacity,
    onChangeOpacity,
    smoothRadar,
    onToggleSmooth,
    liquidFlow,
    onToggleLiquidFlow,
    stormBloom,
    onToggleStormBloom,
  } = props;

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [regionOpen, setRegionOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const regionWrapRef = useRef<HTMLDivElement | null>(null);
  const opacityRef = useRef<HTMLInputElement | null>(null);

  // Sync slider CSS vars per modern-web-guidance/slider
  useEffect(() => {
    const el = opacityRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '20');
    el.style.setProperty('--attr-max', '100');
    el.style.setProperty('--control-value', String(Math.round(radarOpacity * 100)));
  }, [radarOpacity]);

  // Global "/" shortcut focuses search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA'
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        setRegionOpen(false);
        searchInputRef.current?.blur();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Dismiss dropdowns on outside click
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (searchWrapRef.current && !searchWrapRef.current.contains(target)) {
        setSearchOpen(false);
      }
      if (regionWrapRef.current && !regionWrapRef.current.contains(target)) {
        setRegionOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, []);

  // Debounced search against local radar stations + Open-Meteo geocoder
  useEffect(() => {
    if (!query.trim()) {
      setResults([]);
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      searchLocations(query, stations, ctrl.signal).then((items) => {
        if (!ctrl.signal.aborted) {
          setResults(items);
          setSearchOpen(true);
        }
      });
    }, 180);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, stations]);

  const activeRegion =
    REGION_PRESETS.find((r) => r.id === activeRegionId) ?? REGION_PRESETS[0];

  return (
    <header className="oktas-topbar" aria-label="Primary controls">
      {/* Brand + Search Cluster */}
      <div className="glass-pill brand-search-cluster">
        <div className="brand-mark" title="Oktas — Open Multi-Agency Weather Radar (oktas.app)">
          <svg
            className="brand-svg"
            viewBox="0 0 32 32"
            fill="none"
            aria-hidden="true"
          >
            {/* Outer sky-dome ring divided into 8 oktas */}
            <circle
              cx="16"
              cy="16"
              r="12.2"
              stroke="currentColor"
              strokeOpacity="0.34"
              strokeWidth="1.4"
            />
            {/* 3/8 okta clockwise sweep wedges */}
            <path
              d="M16 16 L16 3.8 A12.2 12.2 0 0 1 24.63 7.37 Z"
              fill="currentColor"
              fillOpacity="0.2"
            />
            <path
              d="M16 16 L24.63 7.37 A12.2 12.2 0 0 1 28.2 16 Z"
              fill="currentColor"
              fillOpacity="0.4"
            />
            <path
              d="M16 16 L28.2 16 A12.2 12.2 0 0 1 24.63 24.63 Z"
              fill="currentColor"
              fillOpacity="0.68"
            />
            {/* 8-okta radial tick axes */}
            <g stroke="currentColor" strokeOpacity="0.24" strokeWidth="0.9">
              <line x1="16" y1="3.8" x2="16" y2="28.2" />
              <line x1="3.8" y1="16" x2="28.2" y2="16" />
              <line x1="7.37" y1="7.37" x2="24.63" y2="24.63" />
              <line x1="24.63" y1="7.37" x2="7.37" y2="24.63" />
            </g>
            {/* Leading sweep beam & core */}
            <line
              x1="16"
              y1="16"
              x2="24.63"
              y2="24.63"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
            <circle cx="16" cy="16" r="2.5" fill="currentColor" />
          </svg>
          <div className="brand-text">
            <span className="brand-name">Oktas</span>
            <span className="brand-status">
              <span
                className={`status-dot ${isLoading ? 'is-loading' : 'is-live'}`}
                aria-hidden="true"
              />
              <span>{statusLabel}</span>
            </span>
          </div>
        </div>

        <span className="pill-divider" aria-hidden="true" />

        <div className="search-wrap" ref={searchWrapRef}>
          <Search className="search-icon" size={15} aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            className="search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onFocus={() => results.length > 0 && setSearchOpen(true)}
            placeholder="City, ZIP, or radar (KLOT)…"
            aria-label="Search city, ZIP code, or radar station"
            autoComplete="off"
          />
          {query ? (
            <button
              type="button"
              className="icon-mini-btn"
              onClick={() => {
                setQuery('');
                setResults([]);
                setSearchOpen(false);
              }}
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          ) : (
            <kbd className="search-kbd" aria-hidden="true">
              /
            </kbd>
          )}

          {searchOpen && results.length > 0 && (
            <ul className="floating-menu search-results" role="listbox">
              {results.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="menu-row"
                    onClick={() => {
                      onSelectSearchResult(item);
                      setSearchOpen(false);
                      setQuery('');
                    }}
                  >
                    {item.kind === 'station' ? (
                      <Radio size={15} className="row-icon accent" />
                    ) : (
                      <MapPin size={15} className="row-icon" />
                    )}
                    <span className="row-text">
                      <span className="row-title">{item.title}</span>
                      <span className="row-sub">{item.subtitle}</span>
                    </span>
                    {item.kind === 'station' && (
                      <span className="micro-badge">Pro Dome</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <button
          type="button"
          className={`icon-btn locate-btn ${hasUserLocation ? 'is-located' : ''} ${locating ? 'is-locating' : ''}`}
          onClick={onLocateMe}
          title={
            hasUserLocation
              ? 'Re-center on your location & open local forecast'
              : 'Detect my location'
          }
          aria-label="Center on my location"
        >
          <Crosshair size={16} />
        </button>
      </div>

      {/* Right Action Cluster */}
      <div className="glass-pill actions-cluster">
        {/* Region switcher */}
        <div className="dropdown-wrap" ref={regionWrapRef}>
          <button
            type="button"
            className="action-btn"
            onClick={() => setRegionOpen((v) => !v)}
            aria-expanded={regionOpen}
            aria-haspopup="menu"
          >
            <Globe2 size={15} aria-hidden="true" />
            <span>{activeRegion.shortLabel}</span>
          </button>

          {regionOpen && (
            <div className="floating-menu region-menu" role="menu">
              <div className="menu-heading">Jump to Region</div>
              {REGION_PRESETS.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  role="menuitem"
                  className={`menu-row ${r.id === activeRegionId ? 'is-active' : ''}`}
                  onClick={() => {
                    onSelectRegion(r);
                    setRegionOpen(false);
                  }}
                >
                  <span className="row-title">{r.label}</span>
                  {r.badge && <span className="micro-badge">{r.badge}</span>}
                  {r.id === activeRegionId && <Check size={14} className="accent" />}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Animated GPU Wind Streamlines toggle + Altitude quick-cycle */}
        <div className={`wind-btn-group ${windEnabled ? 'is-on' : ''}`}>
          <button
            type="button"
            className={`action-btn wind-btn ${windEnabled ? 'is-on' : ''}`}
            onClick={onToggleWind}
            aria-pressed={windEnabled}
            title="Toggle 60 FPS animated GPU wind streamlines (W)"
          >
            <Wind size={15} aria-hidden="true" />
            <span className="hide-sm">Wind</span>
          </button>
          {windEnabled && (
            <button
              type="button"
              className="wind-alt-chip"
              onClick={onCycleWindAltitude}
              title={`Wind altitude: ${WIND_ALTITUDES[windAltitude].label} (${WIND_ALTITUDES[windAltitude].approxHeight}) — click to cycle`}
              aria-label={`Cycle wind altitude, current ${WIND_ALTITUDES[windAltitude].label}`}
            >
              {WIND_ALTITUDES[windAltitude].shortLabel}
            </button>
          )}
        </div>

        {/* Live NWS Alerts toggle */}
        <button
          type="button"
          className={`action-btn alerts-btn ${alertsEnabled ? 'is-on' : ''}`}
          onClick={onToggleAlerts}
          title="Toggle live NWS Weather Warning polygons"
          aria-pressed={alertsEnabled}
        >
          <AlertTriangle size={15} aria-hidden="true" />
          <span className="hide-sm">Alerts</span>
          {alertsCount > 0 && <span className="count-chip">{alertsCount}</span>}
        </button>

        {/* Pro Mode Toggle */}
        <button
          type="button"
          className={`pro-toggle-btn ${proMode ? 'is-pro' : ''}`}
          onClick={onTogglePro}
          aria-pressed={proMode}
          title="Toggle Pro Mode (NEXRAD Level II, FAA TDWR, Velocity, CC, GOES Satellite)"
        >
          {proMode ? (
            <SlidersHorizontal size={15} aria-hidden="true" />
          ) : (
            <Sparkles size={15} aria-hidden="true" />
          )}
          <span>Pro</span>
        </button>

        {/* Settings Popover (Native HTML Popover API per modern-web-guidance) */}
        <button
          type="button"
          className="icon-btn"
          popoverTarget="oktas-settings-popover"
          aria-label="Appearance and radar settings"
          title="Appearance, units & data sources"
        >
          <Settings2 size={16} />
        </button>
      </div>

      {/* Native top-layer Settings Popover */}
      <div
        id="oktas-settings-popover"
        popover="auto"
        className="settings-popover glass-surface"
        aria-label="Settings and open data sources"
      >
        <div className="popover-header">
          <span className="popover-title">Display &amp; Feeds</span>
          <button
            type="button"
            className="icon-mini-btn"
            popoverTarget="oktas-settings-popover"
            popoverTargetAction="hide"
            aria-label="Close settings"
          >
            <X size={15} />
          </button>
        </div>

        <div className="setting-group">
          <span className="setting-label">Appearance</span>
          <div className="segmented-3" role="radiogroup" aria-label="Color theme">
            {(
              [
                ['system', `System (${resolvedTheme === 'dark' ? 'Dark' : 'Light'})`],
                ['dark', 'Dark'],
                ['light', 'Light'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="radio"
                aria-checked={colorSchemePref === val}
                className={`seg-btn ${colorSchemePref === val ? 'is-active' : ''}`}
                onClick={() => onChangeColorScheme(val)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="setting-group">
          <span className="setting-label">Units</span>
          <div className="segmented-2" role="radiogroup" aria-label="Measurement units">
            <button
              type="button"
              role="radio"
              aria-checked={units === 'imperial'}
              className={`seg-btn ${units === 'imperial' ? 'is-active' : ''}`}
              onClick={() => onChangeUnits('imperial')}
            >
              °F · mph · ft
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={units === 'metric'}
              className={`seg-btn ${units === 'metric' ? 'is-active' : ''}`}
              onClick={() => onChangeUnits('metric')}
            >
              °C · km/h · m
            </button>
          </div>
        </div>

        <div className="setting-group">
          <div className="setting-label-row">
            <label htmlFor="oktas-opacity-slider" className="setting-label">
              Radar Opacity
            </label>
            <span className="mono-val">{Math.round(radarOpacity * 100)}%</span>
          </div>
          <input
            ref={opacityRef}
            id="oktas-opacity-slider"
            type="range"
            className="oktas-range"
            min={20}
            max={100}
            step={5}
            value={Math.round(radarOpacity * 100)}
            aria-valuetext={`${Math.round(radarOpacity * 100)} percent`}
            onChange={(e) => onChangeOpacity(Number(e.target.value) / 100)}
          />
        </div>

        <div className="setting-group">
          <div className="setting-label-row">
            <span className="setting-label">Gate Filtering</span>
            <button
              type="button"
              className={`chip-toggle ${smoothRadar ? 'is-on' : ''}`}
              onClick={onToggleSmooth}
              aria-pressed={smoothRadar}
            >
              {smoothRadar ? 'Smooth' : 'Crisp Raw Gates'}
            </button>
          </div>
          <div className="setting-label-row">
            <span className="setting-label">60 FPS Liquid Flow</span>
            <button
              type="button"
              className={`chip-toggle ${liquidFlow ? 'is-on' : ''}`}
              onClick={onToggleLiquidFlow}
              aria-pressed={liquidFlow}
              title="Smooth optical-flow GPU morphing between radar frames"
            >
              {liquidFlow ? 'Optical Flow' : 'Step Frames'}
            </button>
          </div>
          <div className="setting-label-row">
            <span className="setting-label">Severe-Core Bloom</span>
            <button
              type="button"
              className={`chip-toggle ${stormBloom ? 'is-on' : ''}`}
              onClick={onToggleStormBloom}
              aria-pressed={stormBloom}
              title="Subtle GPU glow halo around intense >= 45 dBZ cores in Dark mode"
            >
              {stormBloom ? 'On' : 'Off'}
            </button>
          </div>
        </div>

        <div className="setting-group">
          <span className="setting-label">Unified Color Palette</span>
          <div className="palette-grid">
            {(Object.keys(RADAR_PALETTES) as PaletteId[]).map((pid) => {
              const p = RADAR_PALETTES[pid];
              return (
                <button
                  key={pid}
                  type="button"
                  className={`palette-card ${palette === pid ? 'is-active' : ''}`}
                  onClick={() => onChangePalette(pid)}
                >
                  <span
                    className="palette-swatch"
                    style={{ background: buildGradientCss(p.rainStops, 0, 75) }}
                  />
                  <span className="palette-name">{p.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        <details className="sources-details">
          <summary>Live Public Radar Feeds ({RADAR_PROVIDERS.length})</summary>
          <ul className="sources-list">
            {RADAR_PROVIDERS.map((src) => (
              <li key={src.id}>
                <span className="source-title">
                  {src.agency}{' '}
                  {src.status === 'beta' && <span className="micro-badge">Beta</span>}
                </span>
                <span className="source-meta">
                  {src.region} · {src.resolution}
                </span>
              </li>
            ))}
          </ul>
          <p className="sources-note">
            100% browser-direct open government &amp; academic feeds — zero backend, zero
            tracking, zero API paywalls.
          </p>
        </details>
      </div>
    </header>
  );
}
