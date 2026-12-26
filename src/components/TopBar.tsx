import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Compass,
  Crosshair,
  Download,
  Globe2,
  Link2,
  Loader2,
  Map as MapIcon,
  MapPin,
  Radio,
  Ruler,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Star,
  Wind,
  X,
  Zap,
} from 'lucide-react';
import { RADAR_PALETTES, buildGradientCss } from '../data/palettes';
import { REGION_PRESETS } from '../data/regions';
import { BASEMAP_ORDER, BASEMAP_SPECS } from '../map/basemap';
import { RADAR_PROVIDERS } from '../providers/registry';
import { SATELLITE_LAYERS } from '../providers/satellite';
import { fetchBaricSystemHealth, type BaricSystemHealth } from '../providers/telemetry';
import { searchLocations } from '../providers/weather';
import { WIND_ALTITUDES } from '../providers/wind';
import { handleRadioGroupKeyDown } from '../utils/a11y';
import type {
  BasemapStyle,
  ColorSchemePreference,
  PaletteId,
  RadarStation,
  RegionPreset,
  SatelliteMode,
  SavedLocation,
  SearchResult,
  UnitsSystem,
  WindAltitude,
} from '../types/radar';

interface TopBarProps {
  view3D: boolean;
  onToggle3D: () => void;
  terrainExaggeration: number;
  onCycleTerrainExaggeration: () => void;
  buildings3D: boolean;
  onToggleBuildings3D: () => void;
  stormRelief3D: boolean;
  onToggleStormRelief3D: () => void;
  estimatedRelief3D: boolean;
  onToggleEstimatedRelief3D: () => void;
  proMode: boolean;
  onTogglePro: () => void;
  onShareView: () => Promise<boolean>;
  statusLabel: string;
  isLoading: boolean;
  stations: RadarStation[];
  savedLocations: SavedLocation[];
  onSelectSavedLocation: (loc: SavedLocation) => void;
  onRemoveSavedLocation: (id: string) => void;
  activeRegionId: string;
  onSelectRegion: (region: RegionPreset) => void;
  onSelectSearchResult: (result: SearchResult) => void;
  onLocateMe: () => void;
  hasUserLocation: boolean;
  locating: boolean;
  alertsCount: number;
  alertsEnabled: boolean;
  onToggleAlerts: () => void;
  personalAlertsCount: number;
  alertCenterOpen: boolean;
  onToggleAlertCenter: () => void;
  windEnabled: boolean;
  windAltitude: WindAltitude;
  onToggleWind: () => void;
  onCycleWindAltitude: () => void;
  satelliteMode: SatelliteMode;
  onToggleClouds: () => void;
  onCycleSatelliteMode: () => void;
  onChangeSatelliteMode: (mode: SatelliteMode) => void;
  isobarsEnabled: boolean;
  onToggleIsobars: () => void;
  colorSchemePref: ColorSchemePreference;
  systemPrefersDark: boolean;
  onChangeColorScheme: (pref: ColorSchemePreference) => void;
  basemap: BasemapStyle;
  basemapLoading?: boolean;
  onChangeBasemap: (style: BasemapStyle) => void;
  onCycleBasemap: () => void;
  onSettingsOpen?: () => void;
  units: UnitsSystem;
  onChangeUnits: (u: UnitsSystem) => void;
  palette: PaletteId;
  onChangePalette: (p: PaletteId) => void;
  radarOpacity: number;
  onChangeOpacity: (v: number) => void;
  cloudOpacity: number;
  onChangeCloudOpacity: (v: number) => void;
  smoothRadar: boolean;
  onToggleSmooth: () => void;
  winterPrecip: boolean;
  onToggleWinterPrecip: () => void;
  liquidFlow: boolean;
  onToggleLiquidFlow: () => void;
  stormBloom: boolean;
  onToggleStormBloom: () => void;
  measureMode: boolean;
  onToggleMeasureMode: () => void;
  stormTracksEnabled: boolean;
  onToggleStormTracks: () => void;
  lightningEnabled: boolean;
  onToggleLightning: () => void;
  canInstallPwa: boolean;
  isStandalonePwa: boolean;
  onInstallPwa: () => void;
  telemetryEnabled: boolean;
  onToggleTelemetry: () => void;
}

export function TopBar(props: TopBarProps) {
  const {
    view3D,
    onToggle3D,
    terrainExaggeration,
    onCycleTerrainExaggeration,
    buildings3D,
    onToggleBuildings3D,
    stormRelief3D,
    onToggleStormRelief3D,
    estimatedRelief3D,
    onToggleEstimatedRelief3D,
    proMode,
    onTogglePro,
    onShareView,
    statusLabel,
    isLoading,
    stations,
    savedLocations,
    onSelectSavedLocation,
    onRemoveSavedLocation,
    activeRegionId,
    onSelectRegion,
    onSelectSearchResult,
    onLocateMe,
    hasUserLocation,
    locating,
    alertsCount,
    alertsEnabled,
    onToggleAlerts,
    personalAlertsCount,
    alertCenterOpen,
    onToggleAlertCenter,
    windEnabled,
    windAltitude,
    onToggleWind,
    onCycleWindAltitude,
    satelliteMode,
    onToggleClouds,
    onCycleSatelliteMode,
    onChangeSatelliteMode,
    isobarsEnabled,
    onToggleIsobars,
    colorSchemePref,
    systemPrefersDark,
    onChangeColorScheme,
    basemap,
    basemapLoading = false,
    onChangeBasemap,
    onCycleBasemap,
    onSettingsOpen,
    units,
    onChangeUnits,
    palette,
    onChangePalette,
    radarOpacity,
    onChangeOpacity,
    cloudOpacity,
    onChangeCloudOpacity,
    smoothRadar,
    onToggleSmooth,
    winterPrecip,
    onToggleWinterPrecip,
    liquidFlow,
    onToggleLiquidFlow,
    stormBloom,
    onToggleStormBloom,
    measureMode,
    onToggleMeasureMode,
    stormTracksEnabled,
    onToggleStormTracks,
    lightningEnabled,
    onToggleLightning,
    canInstallPwa,
    isStandalonePwa,
    onInstallPwa,
    telemetryEnabled,
    onToggleTelemetry,
  } = props;

  const [systemHealth, setSystemHealth] = useState<BaricSystemHealth | null>(null);
  const [settingsTab, setSettingsTab] = useState<'display' | 'layers' | 'feeds'>('display');
  const settingsTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const cloudOpacityRef = useRef<HTMLInputElement | null>(null);

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeResultIdx, setActiveResultIdx] = useState(-1);
  const [regionOpen, setRegionOpen] = useState(false);
  const [regionAnchor, setRegionAnchor] = useState<{ top: number; left: number } | null>(null);
  const [railOverflow, setRailOverflow] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const [shareState, setShareState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [shareMessage, setShareMessage] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const regionBtnRef = useRef<HTMLButtonElement | null>(null);
  const regionMenuRef = useRef<HTMLDivElement | null>(null);
  const actionsRailRef = useRef<HTMLDivElement | null>(null);
  const settingsPopoverRef = useRef<HTMLDivElement | null>(null);
  const opacityRef = useRef<HTMLInputElement | null>(null);
  const shareTimerRef = useRef<number | null>(null);
  const lastShareMsgRef = useRef('');
  const healthAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (shareTimerRef.current !== null) window.clearTimeout(shareTimerRef.current);
      healthAbortRef.current?.abort();
      healthAbortRef.current = null;
    };
  }, []);

  // Track horizontal overflow on the mobile swipeable action rail for adaptive edge fade hints
  useEffect(() => {
    const el = actionsRailRef.current;
    if (!el) return;
    const update = () => {
      const left = el.scrollLeft > 4;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
      setRailOverflow((prev) =>
        prev.left === left && prev.right === right ? prev : { left, right },
      );
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [satelliteMode, windEnabled, alertsCount, personalAlertsCount, proMode, view3D, basemap, activeRegionId]);

  // Dismiss LocationDrawer / StormCellCard and fetch feed health whenever Settings popover opens
  useEffect(() => {
    const pop = settingsPopoverRef.current;
    if (!pop) return;
    const onToggle = (ev: Event) => {
      const state = (ev as ToggleEvent).newState;
      document.documentElement.classList.toggle('baric-settings-open', state === 'open');
      if (state === 'open') {
        setSearchOpen(false);
        setRegionOpen(false);
        onSettingsOpen?.();
        healthAbortRef.current?.abort();
        const ctrl = new AbortController();
        healthAbortRef.current = ctrl;
        void fetchBaricSystemHealth(ctrl.signal)
          .then((h) => {
            if (!ctrl.signal.aborted && h) setSystemHealth(h);
          })
          .catch(() => {});
      }
    };
    pop.addEventListener('toggle', onToggle);
    return () => {
      pop.removeEventListener('toggle', onToggle);
      document.documentElement.classList.remove('baric-settings-open');
    };
  }, [onSettingsOpen]);

  // Close fixed region dropdown if viewport resizes or horizontal rail scrolls
  useEffect(() => {
    if (!regionOpen) return;
    const close = () => setRegionOpen(false);
    const rail = actionsRailRef.current;
    window.addEventListener('resize', close);
    rail?.addEventListener('scroll', close, { passive: true });
    return () => {
      window.removeEventListener('resize', close);
      rail?.removeEventListener('scroll', close);
    };
  }, [regionOpen]);

  // Copy-button feedback following modern-web-guidance/copy-button:
  // never disables the button, uses sibling role="status" bubble shown via opacity,
  // and appends NBSP on repeat messages so VoiceOver announces repeat clicks.
  const handleCopyLinkClick = async () => {
    let ok = false;
    try {
      ok = await onShareView();
    } catch {
      ok = false;
    }
    if (shareTimerRef.current !== null) window.clearTimeout(shareTimerRef.current);
    let msg = ok ? 'Link copied' : 'Copy failed';
    if (msg === lastShareMsgRef.current) msg += '\u00A0';
    lastShareMsgRef.current = msg;
    setShareState(ok ? 'copied' : 'failed');
    setShareMessage(msg);
    shareTimerRef.current = window.setTimeout(() => {
      setShareState('idle');
      setShareMessage('');
      shareTimerRef.current = null;
    }, 2000);
  };

  // Sync slider CSS vars per modern-web-guidance/slider
  useEffect(() => {
    const el = opacityRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '20');
    el.style.setProperty('--attr-max', '100');
    el.style.setProperty('--control-value', String(Math.round(radarOpacity * 100)));
  }, [radarOpacity, settingsTab]);

  useEffect(() => {
    const el = cloudOpacityRef.current;
    if (!el) return;
    el.style.setProperty('--attr-min', '20');
    el.style.setProperty('--attr-max', '100');
    el.style.setProperty('--control-value', String(Math.round(cloudOpacity * 100)));
  }, [cloudOpacity, settingsTab]);

  const SETTINGS_TABS: Array<{ id: 'display' | 'layers' | 'feeds'; label: string }> = [
    { id: 'display', label: 'Display' },
    { id: 'layers', label: 'Layers & 3D' },
    { id: 'feeds', label: 'Feeds' },
  ];

  const handleSettingsTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const curIdx = SETTINGS_TABS.findIndex((t) => t.id === settingsTab);
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % SETTINGS_TABS.length;
    else if (e.key === 'ArrowLeft')
      nextIdx = (curIdx - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = SETTINGS_TABS.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      e.stopPropagation();
      setSettingsTab(SETTINGS_TABS[nextIdx].id);
      settingsTabRefs.current[nextIdx]?.focus();
    }
  };

  // Global "/" shortcut focuses search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      if (
        e.key === '/' &&
        active?.tagName !== 'INPUT' &&
        active?.tagName !== 'TEXTAREA' &&
        active?.tagName !== 'SELECT' &&
        !active?.isContentEditable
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
      if (
        regionBtnRef.current &&
        !regionBtnRef.current.contains(target) &&
        (!regionMenuRef.current || !regionMenuRef.current.contains(target))
      ) {
        setRegionOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, []);

  // Debounced search against local radar stations + Open-Meteo geocoder
  useEffect(() => {
    setActiveResultIdx(-1);
    if (!query.trim()) {
      setResults([]);
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      searchLocations(query, stations, ctrl.signal)
        .then((items) => {
          if (!ctrl.signal.aborted) {
            setResults(items);
            setActiveResultIdx(-1);
            setSearchOpen(true);
          }
        })
        .catch(() => {
          // Ignore aborted or transient search errors
        });
    }, 180);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, stations]);

  const activeRegion =
    REGION_PRESETS.find((r) => r.id === activeRegionId) ?? REGION_PRESETS[0];

  const showingSaved = searchOpen && !query.trim() && savedLocations.length > 0;
  const showingResults = searchOpen && query.trim().length > 0 && results.length > 0;
  const searchListVisible = showingResults || showingSaved;
  const searchListCount = showingResults
    ? results.length
    : showingSaved
      ? savedLocations.length
      : 0;
  const activeOptionId =
    searchListVisible && activeResultIdx >= 0 && activeResultIdx < searchListCount
      ? `baric-search-opt-${activeResultIdx}`
      : undefined;

  const commitSearchResult = (item: SearchResult) => {
    onSelectSearchResult(item);
    setSearchOpen(false);
    setQuery('');
    setActiveResultIdx(-1);
    searchInputRef.current?.blur();
  };

  const commitSavedLocation = (loc: SavedLocation) => {
    onSelectSavedLocation(loc);
    setSearchOpen(false);
    setActiveResultIdx(-1);
    searchInputRef.current?.blur();
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      if (!searchOpen && (results.length > 0 || (!query.trim() && savedLocations.length > 0))) {
        setSearchOpen(true);
        setActiveResultIdx(0);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (searchListCount > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveResultIdx((prev) => (prev + 1) % searchListCount);
      }
    } else if (e.key === 'ArrowUp') {
      if (searchListCount > 0) {
        e.preventDefault();
        e.stopPropagation();
        setActiveResultIdx((prev) => (prev <= 0 ? searchListCount - 1 : prev - 1));
      }
    } else if (e.key === 'Home' && searchListVisible && searchListCount > 0) {
      e.preventDefault();
      setActiveResultIdx(0);
    } else if (e.key === 'End' && searchListVisible && searchListCount > 0) {
      e.preventDefault();
      setActiveResultIdx(searchListCount - 1);
    } else if (e.key === 'Enter') {
      if (showingResults) {
        e.preventDefault();
        const target = results[activeResultIdx >= 0 ? activeResultIdx : 0];
        if (target) commitSearchResult(target);
      } else if (showingSaved && activeResultIdx >= 0 && savedLocations[activeResultIdx]) {
        e.preventDefault();
        commitSavedLocation(savedLocations[activeResultIdx]);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setSearchOpen(false);
      setActiveResultIdx(-1);
      searchInputRef.current?.blur();
    }
  };

  const openRegionMenu = (focusItem: boolean) => {
    if (regionBtnRef.current) {
      const rect = regionBtnRef.current.getBoundingClientRect();
      const menuW = 220;
      const left = Math.max(10, Math.min(rect.left, window.innerWidth - menuW - 10));
      setRegionAnchor({ top: rect.bottom + 10, left });
    }
    setRegionOpen(true);
    if (focusItem) {
      requestAnimationFrame(() => {
        const menu = regionMenuRef.current;
        if (!menu) return;
        const active =
          menu.querySelector<HTMLButtonElement>('[role="menuitem"].is-active') ??
          menu.querySelector<HTMLButtonElement>('[role="menuitem"]');
        active?.focus();
      });
    }
  };

  const handleRegionMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const menu = regionMenuRef.current;
    if (!menu) return;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    if (items.length === 0) return;
    const idx = items.findIndex((el) => el === document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      items[(idx + 1) % items.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      items[idx <= 0 ? items.length - 1 : idx - 1]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      items[items.length - 1]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setRegionOpen(false);
      regionBtnRef.current?.focus();
    } else if (e.key === 'Tab') {
      setRegionOpen(false);
    }
  };

  return (
    <header className="baric-topbar" aria-label="Primary controls">
      {/* Brand + Search Cluster */}
      <div className="glass-pill brand-search-cluster">
        <div className="brand-mark" title="Baric — Open Multi-Agency Weather Radar (baric.app)">
          <svg
            className="brand-svg"
            viewBox="0 0 32 32"
            fill="none"
            aria-hidden="true"
          >
            {/* Eccentric atmospheric isobar contours around a baric pressure core */}
            <g transform="rotate(-24 16 16)">
              <ellipse
                cx="16"
                cy="16"
                rx="12"
                ry="10"
                stroke="currentColor"
                strokeOpacity="0.4"
                strokeWidth="1.35"
              />
              <ellipse
                cx="17.3"
                cy="15.5"
                rx="8.3"
                ry="6.7"
                stroke="currentColor"
                strokeOpacity="0.68"
                strokeWidth="1.45"
              />
              <ellipse
                cx="18.4"
                cy="15.1"
                rx="4.7"
                ry="3.7"
                stroke="currentColor"
                strokeOpacity="0.92"
                strokeWidth="1.55"
              />
              <circle cx="19.2" cy="14.85" r="1.8" fill="currentColor" />
            </g>
          </svg>
          <div className="brand-text">
            <h1 className="brand-name">
              <span>Baric</span>
              <span
                className={`status-dot brand-dot-mobile ${isLoading ? 'is-loading' : 'is-live'}`}
                aria-hidden="true"
              />
            </h1>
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
            id="baric-search-input"
            name="location-search"
            type="search"
            role="combobox"
            className="search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            onFocus={() => {
              if (results.length > 0 || (!query.trim() && savedLocations.length > 0)) {
                setSearchOpen(true);
              }
            }}
            placeholder="City, ZIP, radar…"
            aria-label="Search city, ZIP code, or radar station"
            aria-autocomplete="list"
            aria-expanded={searchListVisible}
            aria-controls={searchListVisible ? 'baric-search-listbox' : undefined}
            aria-activedescendant={activeOptionId}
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
                setActiveResultIdx(-1);
              }}
              aria-label="Clear search"
            >
              <X size={14} aria-hidden="true" />
            </button>
          ) : (
            <kbd className="search-kbd" aria-hidden="true">
              /
            </kbd>
          )}

          {showingSaved && (
            <div className="floating-menu search-results saved-places-menu" role="region" aria-label="Saved places">
              <div className="menu-heading">Saved Places</div>
              <ul id="baric-search-listbox" role="listbox" aria-label="Saved places" className="saved-places-list">
                {savedLocations.map((loc, idx) => (
                  <li
                    key={loc.id}
                    id={`baric-search-opt-${idx}`}
                    role="option"
                    aria-selected={idx === activeResultIdx}
                    className="saved-place-row"
                  >
                    <button
                      type="button"
                      tabIndex={-1}
                      className={`menu-row saved-place-btn ${idx === activeResultIdx ? 'is-highlighted' : ''}`}
                      onMouseEnter={() => setActiveResultIdx(idx)}
                      onClick={() => commitSavedLocation(loc)}
                    >
                      <Star size={14} className="row-icon saved-star" fill="currentColor" aria-hidden="true" />
                      <span className="row-text">
                        <span className="row-title">{loc.name}</span>
                        <span className="row-sub">
                          {Math.abs(loc.lat).toFixed(2)}°{loc.lat >= 0 ? 'N' : 'S'},{' '}
                          {Math.abs(loc.lon).toFixed(2)}°{loc.lon >= 0 ? 'E' : 'W'}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="icon-mini-btn saved-remove-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveSavedLocation(loc.id);
                      }}
                      aria-label={`Remove ${loc.name} from saved places`}
                      title="Remove saved place"
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {showingResults && (
            <ul
              id="baric-search-listbox"
              role="listbox"
              className="floating-menu search-results"
              aria-label="Search results"
            >
              {results.map((item, idx) => (
                <li
                  key={item.id}
                  id={`baric-search-opt-${idx}`}
                  role="option"
                  aria-selected={idx === activeResultIdx}
                >
                  <button
                    type="button"
                    tabIndex={-1}
                    className={`menu-row ${idx === activeResultIdx ? 'is-highlighted' : ''}`}
                    onMouseEnter={() => setActiveResultIdx(idx)}
                    onClick={() => commitSearchResult(item)}
                  >
                    {item.kind === 'station' ? (
                      <Radio size={15} className="row-icon accent" aria-hidden="true" />
                    ) : (
                      <MapPin size={15} className="row-icon" aria-hidden="true" />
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
              : 'Locate me on map'
          }
          aria-label={locating ? 'Finding my location' : 'Locate me on map'}
        >
          <Crosshair size={16} aria-hidden="true" />
          <span className="show-mobile-lbl">{locating ? 'Finding…' : 'Locate'}</span>
        </button>
      </div>

      {/* Right Action Cluster (swipeable labeled chip rail on mobile) */}
      <div
        className="glass-pill actions-cluster"
        role="region"
        aria-label="Map layers and controls"
      >
        <div className="actions-rail-wrap">
          {railOverflow.left && (
            <button
              type="button"
              className="rail-scroll-cue is-left"
              onClick={() => {
                const el = actionsRailRef.current;
                if (!el) return;
                const step = Math.max(150, Math.round(el.clientWidth * 0.8));
                const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
                el.scrollTo({ left: Math.max(0, el.scrollLeft - step), behavior: reduced ? 'auto' : 'smooth' });
              }}
              aria-label="Scroll layer buttons left"
              title="Scroll left"
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
          )}
          <div
            ref={actionsRailRef}
            className={`actions-rail ${railOverflow.left ? 'has-more-left' : ''} ${railOverflow.right ? 'has-more-right' : ''}`}
          >
          {/* Region switcher (menu mounted adjacent in DOM for 1-Tab / ArrowDown keyboard flow) */}
          <div className="dropdown-wrap action-item-region">
            <button
              ref={regionBtnRef}
              type="button"
              className="action-btn region-btn"
              onClick={() => {
                if (regionOpen) {
                  setRegionOpen(false);
                } else {
                  openRegionMenu(false);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  e.stopPropagation();
                  openRegionMenu(true);
                }
              }}
              aria-expanded={regionOpen}
              aria-haspopup="menu"
              aria-controls={regionOpen ? 'baric-region-menu' : undefined}
              aria-label={`Jump to region (currently ${activeRegion.shortLabel})`}
              title={`Viewport: ${activeRegion.label} — radar sources auto-interleave as you pan`}
            >
              <Globe2 size={15} aria-hidden="true" />
              <span className="region-label">{activeRegion.shortLabel}</span>
            </button>
            {regionOpen && (
              <div
                ref={regionMenuRef}
                id="baric-region-menu"
                className="floating-menu region-menu"
                role="menu"
                aria-label="Jump to Region"
                onKeyDown={handleRegionMenuKeyDown}
                style={
                  regionAnchor
                    ? { top: `${regionAnchor.top}px`, left: `${regionAnchor.left}px`, right: 'auto' }
                    : undefined
                }
              >
                <div className="menu-heading">Jump to Region</div>
                <div className="menu-sub-hint">Radar sources auto-interleave as you pan</div>
                {REGION_PRESETS.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    role="menuitem"
                    className={`menu-row ${r.id === activeRegionId ? 'is-active' : ''}`}
                    onClick={() => {
                      onSelectRegion(r);
                      setRegionOpen(false);
                      regionBtnRef.current?.focus();
                    }}
                  >
                    <span className="row-title">{r.label}</span>
                    {r.badge && <span className="micro-badge">{r.badge}</span>}
                    {r.id === activeRegionId && <Check size={14} className="accent" aria-hidden="true" />}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Global Cloud Coverage & Satellite Overlay toggle + Band quick-cycle */}
          <div className={`sat-btn-group action-item-clouds ${satelliteMode !== 'off' ? 'is-on' : ''}`}>
            <button
              type="button"
              className={`action-btn sat-btn ${satelliteMode !== 'off' ? 'is-on' : ''}`}
              onClick={onToggleClouds}
              aria-pressed={satelliteMode !== 'off'}
              title={
                satelliteMode !== 'off'
                  ? `Cloud/Satellite active: ${SATELLITE_LAYERS[satelliteMode].label} — click to hide (C)`
                  : 'Toggle live Global Cloud Coverage & GOES Satellite overlay (C)'
              }
            >
              <Cloud size={15} aria-hidden="true" />
              <span className="action-label">Clouds</span>
            </button>
            {satelliteMode !== 'off' && (
              <button
                type="button"
                className="sat-mode-chip"
                onClick={onCycleSatelliteMode}
                title={`${SATELLITE_LAYERS[satelliteMode].label}: ${SATELLITE_LAYERS[satelliteMode].description} — click to cycle bands`}
                aria-label={`Cycle satellite band, current ${SATELLITE_LAYERS[satelliteMode].label}`}
              >
                <span>{SATELLITE_LAYERS[satelliteMode].chipLabel}</span>
                <span className="chip-cycle-cue" aria-hidden="true">▾</span>
              </button>
            )}
          </div>

          {/* Animated GPU Wind Streamlines toggle + Altitude quick-cycle */}
          <div className={`wind-btn-group action-item-wind ${windEnabled ? 'is-on' : ''}`}>
            <button
              type="button"
              className={`action-btn wind-btn ${windEnabled ? 'is-on' : ''}`}
              onClick={onToggleWind}
              aria-pressed={windEnabled}
              title="Toggle 60 FPS animated GPU wind streamlines (W)"
            >
              <Wind size={15} aria-hidden="true" />
              <span className="action-label">Wind</span>
            </button>
            {windEnabled && (
              <button
                type="button"
                className="wind-alt-chip"
                onClick={onCycleWindAltitude}
                title={`Wind altitude: ${WIND_ALTITUDES[windAltitude].label} (${WIND_ALTITUDES[windAltitude].approxHeight}) — click to cycle`}
                aria-label={`Cycle wind altitude, current ${WIND_ALTITUDES[windAltitude].label}`}
              >
                <span>{WIND_ALTITUDES[windAltitude].shortLabel}</span>
                <span className="chip-cycle-cue" aria-hidden="true">▾</span>
              </button>
            )}
          </div>

          {/* Live Baric Isobars & H/L Pressure Centers toggle */}
          <button
            type="button"
            className={`action-btn isobars-btn action-item-isobars ${isobarsEnabled ? 'is-on' : ''}`}
            onClick={onToggleIsobars}
            aria-pressed={isobarsEnabled}
            title="Toggle live Baric Isobars & High/Low pressure centers (I)"
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <g transform="rotate(-24 12 12)">
                <ellipse
                  cx="12"
                  cy="12"
                  rx="9.5"
                  ry="7.6"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeOpacity="0.58"
                />
                <ellipse
                  cx="13"
                  cy="11.6"
                  rx="5.4"
                  ry="4.2"
                  stroke="currentColor"
                  strokeWidth="1.8"
                />
                <circle cx="13.8" cy="11.4" r="1.5" fill="currentColor" />
              </g>
            </svg>
            <span className="action-label">Isobars</span>
          </button>

          {/* Live Multi-Agency Weather Alerts toggle */}
          <button
            type="button"
            className={`action-btn alerts-btn action-item-alerts ${alertsEnabled ? 'is-on' : ''}`}
            onClick={onToggleAlerts}
            title="Toggle live Weather Alerts (US NWS · Canada ECCC · MET Norway)"
            aria-pressed={alertsEnabled}
          >
            <AlertTriangle size={15} aria-hidden="true" />
            <span className="action-label">Alerts</span>
            {alertsCount > 0 && <span className="count-chip">{alertsCount}</span>}
          </button>

          {/* 3D Terrain & Camera Pitch Toggle */}
          <button
            type="button"
            className={`action-btn view3d-btn action-item-3d ${view3D ? 'is-on' : ''}`}
            onClick={onToggle3D}
            aria-pressed={view3D}
            title="Toggle 3D Terrain, Camera Pitch & 3D Buildings (3)"
          >
            <Box size={15} aria-hidden="true" />
            <span>3D</span>
          </button>

          {/* Hybrid Satellite / Earth-at-Night / Live Daily Earth Basemap Cycle */}
          <button
            type="button"
            className={`action-btn basemap-btn action-item-basemap ${basemap !== 'vector' ? 'is-on' : ''}`}
            onClick={onCycleBasemap}
            aria-pressed={basemap !== 'vector'}
            aria-busy={basemapLoading || undefined}
            title={`Map Basemap: ${BASEMAP_SPECS[basemap].label} — click to cycle Vector · Satellite · Night · Live Earth (B)`}
          >
            {basemapLoading ? (
              <Loader2 size={15} className="spin" aria-hidden="true" />
            ) : (
              <MapIcon size={15} aria-hidden="true" />
            )}
            <span className="action-label">
              {basemap === 'vector' ? 'Map' : BASEMAP_SPECS[basemap].shortLabel}
            </span>
          </button>

          {/* Pro Mode Toggle */}
          <button
            type="button"
            className={`pro-toggle-btn action-item-pro ${proMode ? 'is-pro' : ''}`}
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

          {/* Shareable Link Copy Button (per modern-web-guidance/copy-button) */}
          <button
            type="button"
            className="icon-btn share-btn action-item-share"
            data-copied={shareState === 'copied' ? '' : undefined}
            data-failed={shareState === 'failed' ? '' : undefined}
            aria-label="Copy shareable link to this radar view"
            title="Copy shareable link to this view"
            onClick={handleCopyLinkClick}
          >
            {shareState === 'copied' ? (
              <Check size={15} aria-hidden="true" />
            ) : shareState === 'failed' ? (
              <AlertTriangle size={15} aria-hidden="true" />
            ) : (
              <Link2 size={15} aria-hidden="true" />
            )}
            <span className="show-mobile-lbl">
              {shareState === 'copied' ? 'Copied' : shareState === 'failed' ? 'Retry' : 'Share'}
            </span>
          </button>
          </div>
          {railOverflow.right && (
            <button
              type="button"
              className="rail-scroll-cue is-right"
              onClick={() => {
                const el = actionsRailRef.current;
                if (!el) return;
                const step = Math.max(150, Math.round(el.clientWidth * 0.8));
                const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
                el.scrollTo({ left: el.scrollLeft + step, behavior: reduced ? 'auto' : 'smooth' });
              }}
              aria-label="More map layers — scroll right"
              title="More layers"
            >
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          )}
        </div>

        {/* Always-visible pinned utility actions on mobile (display: contents on desktop) */}
        <div className="actions-pinned">
          {/* Personal Dark Sky My Alerts Bell */}
          <button
            type="button"
            className={`icon-btn my-alerts-btn ${alertCenterOpen ? 'is-open' : ''} ${
              personalAlertsCount > 0 ? 'has-active' : ''
            }`}
            onClick={onToggleAlertCenter}
            aria-pressed={alertCenterOpen}
            aria-label={
              personalAlertsCount > 0
                ? `Open My Weather Alerts, ${personalAlertsCount} active`
                : 'Open My Weather Alerts and rules'
            }
            title="My Weather Alerts — Dark Sky rain onset, lightning & warning rules (A)"
          >
            {personalAlertsCount > 0 ? (
              <BellRing size={15} aria-hidden="true" />
            ) : (
              <Bell size={15} aria-hidden="true" />
            )}
            {personalAlertsCount > 0 && (
              <span className="my-alerts-dot">{personalAlertsCount}</span>
            )}
          </button>

          {/* Settings Popover (Native HTML Popover API per modern-web-guidance) */}
          <button
            type="button"
            className="icon-btn settings-btn action-item-settings"
            popoverTarget="baric-settings-popover"
            aria-label="Appearance and radar settings"
            title="Appearance, units & data sources"
          >
            <Settings2 size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Share Live-Region Status Bubble (rendered outside toolbar per modern-web-guidance/toolbar) */}
      <span
        className={`copy-tip ${shareState !== 'idle' ? 'is-visible' : ''} ${shareState === 'failed' ? 'is-failed' : ''}`}
        role="status"
      >
        {shareMessage}
      </span>

      {/* Native top-layer Settings Popover */}
      <div
        ref={settingsPopoverRef}
        id="baric-settings-popover"
        popover="auto"
        role="dialog"
        aria-labelledby="baric-settings-title"
        className="settings-popover glass-surface"
      >
        <div className="popover-header">
          <h2 id="baric-settings-title" className="popover-title">Display &amp; Feeds</h2>
          <button
            type="button"
            className="icon-mini-btn"
            popoverTarget="baric-settings-popover"
            popoverTargetAction="hide"
            aria-label="Close settings"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        {/* Accessible 3-tab settings switcher (modern-web-guidance/tabs) */}
        <div
          className="settings-tablist"
          role="tablist"
          aria-label="Settings sections"
          onKeyDown={handleSettingsTabKeyDown}
        >
          {SETTINGS_TABS.map((tab, idx) => (
            <button
              key={tab.id}
              ref={(el) => {
                settingsTabRefs.current[idx] = el;
              }}
              id={`baric-settings-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={settingsTab === tab.id}
              tabIndex={settingsTab === tab.id ? 0 : -1}
              className="settings-tab-btn"
              onClick={() => setSettingsTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Tab 1: Display */}
        <div
          role="tabpanel"
          aria-labelledby="baric-settings-tab-display"
          hidden={settingsTab !== 'display'}
        >
          <div className="settings-tab-content">
            <div className="setting-group">
              <span className="setting-label">Appearance</span>
              <div
                className="segmented-3"
                role="radiogroup"
                aria-label="Color theme"
                onKeyDown={handleRadioGroupKeyDown}
              >
                {(
                  [
                    ['system', `System (${systemPrefersDark ? 'Dark' : 'Light'})`],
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
              <div className="setting-label-row">
                <span className="setting-label">Map Basemap</span>
                <span className="mono-val">{BASEMAP_SPECS[basemap].label}</span>
              </div>
              <div
                className="segmented-4 basemap-grid"
                role="radiogroup"
                aria-label="Map basemap imagery"
                onKeyDown={handleRadioGroupKeyDown}
              >
                {BASEMAP_ORDER.map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={basemap === id}
                    className={`seg-btn ${basemap === id ? 'is-active' : ''}`}
                    title={BASEMAP_SPECS[id].description}
                    onClick={() => onChangeBasemap(id)}
                  >
                    {BASEMAP_SPECS[id].shortLabel}
                  </button>
                ))}
              </div>
              <p className="sat-mode-desc">{BASEMAP_SPECS[basemap].description}</p>
            </div>

            <div className="setting-group">
              <span className="setting-label">Units</span>
              <div
                className="segmented-2"
                role="radiogroup"
                aria-label="Measurement units"
                onKeyDown={handleRadioGroupKeyDown}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={units === 'imperial'}
                  className={`seg-btn ${units === 'imperial' ? 'is-active' : ''}`}
                  onClick={() => onChangeUnits('imperial')}
                >
                  °F · mph · inHg
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={units === 'metric'}
                  className={`seg-btn ${units === 'metric' ? 'is-active' : ''}`}
                  onClick={() => onChangeUnits('metric')}
                >
                  °C · km/h · hPa
                </button>
              </div>
            </div>

            <div className="setting-group">
              <div className="setting-label-row">
                <label htmlFor="baric-opacity-slider" className="setting-label">
                  Radar Opacity
                </label>
                <span className="mono-val">{Math.round(radarOpacity * 100)}%</span>
              </div>
              <input
                ref={opacityRef}
                id="baric-opacity-slider"
                name="radar-opacity"
                type="range"
                className="baric-range"
                min={20}
                max={100}
                step={5}
                value={Math.round(radarOpacity * 100)}
                aria-valuetext={`${Math.round(radarOpacity * 100)} percent`}
                onChange={(e) => onChangeOpacity(Number(e.target.value) / 100)}
              />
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
                      aria-pressed={palette === pid}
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

            {(canInstallPwa || isStandalonePwa) && (
              <div className="setting-group pwa-group">
                {canInstallPwa ? (
                  <button
                    type="button"
                    className="pwa-install-btn"
                    onClick={onInstallPwa}
                  >
                    <Download size={14} aria-hidden="true" />
                    <span>Install Baric App</span>
                  </button>
                ) : (
                  <span className="pwa-installed-note">
                    <Check size={13} aria-hidden="true" />
                    <span>Running as installed app</span>
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Tab 2: Layers & 3D */}
        <div
          role="tabpanel"
          aria-labelledby="baric-settings-tab-layers"
          hidden={settingsTab !== 'layers'}
        >
          <div className="settings-tab-content">
            <div className="setting-group">
              <div className="setting-label-row">
                <span className="setting-label">Cloud &amp; Satellite Overlay</span>
                <span className="mono-val">
                  {satelliteMode === 'off'
                    ? 'Off'
                    : `${SATELLITE_LAYERS[satelliteMode].shortLabel} · Synced`}
                </span>
              </div>
              <div
                className="sat-mode-grid"
                role="radiogroup"
                aria-label="Cloud and satellite band"
                onKeyDown={handleRadioGroupKeyDown}
              >
                {(
                  [
                    ['off', 'Off'],
                    ['clouds', 'Clouds'],
                    ['ir', 'Enh IR'],
                    ['geocolor', 'GeoColor'],
                    ['vis', 'Visible'],
                    ['wv', 'Water Vapor'],
                  ] as Array<[SatelliteMode, string]>
                ).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    role="radio"
                    aria-checked={satelliteMode === val}
                    className={`seg-btn ${satelliteMode === val ? 'is-active' : ''}`}
                    title={val === 'off' ? 'Hide satellite clouds' : SATELLITE_LAYERS[val].description}
                    onClick={() => onChangeSatelliteMode(val)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              {proMode && (
                <div className="sat-pro-group">
                  <span className="sat-pro-label">Pro Meteorologist RGBs</span>
                  <div
                    className="sat-mode-grid sat-mode-grid-2"
                    role="radiogroup"
                    aria-label="Pro satellite RGB composites"
                    onKeyDown={handleRadioGroupKeyDown}
                  >
                    {(
                      [
                        ['night-fog', 'Night Fog'],
                        ['convection', 'Convection'],
                        ['fire', 'Fire / Smoke'],
                        ['airmass', 'Air Mass'],
                      ] as Array<[SatelliteMode, string]>
                    ).map(([val, lbl]) => (
                      <button
                        key={val}
                        type="button"
                        role="radio"
                        aria-checked={satelliteMode === val}
                        className={`seg-btn ${satelliteMode === val ? 'is-active' : ''}`}
                        title={SATELLITE_LAYERS[val as Exclude<SatelliteMode, 'off'>].description}
                        onClick={() => onChangeSatelliteMode(val)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {satelliteMode !== 'off' && (
                <p className="sat-mode-desc">{SATELLITE_LAYERS[satelliteMode].description}</p>
              )}

              <div className={`setting-subslider ${satelliteMode === 'off' ? 'is-muted' : ''}`}>
                <div className="setting-label-row">
                  <label htmlFor="baric-cloud-opacity-slider" className="setting-label">
                    Cloud Opacity
                  </label>
                  <span className="mono-val">{Math.round(cloudOpacity * 100)}%</span>
                </div>
                <input
                  ref={cloudOpacityRef}
                  id="baric-cloud-opacity-slider"
                  name="cloud-opacity"
                  type="range"
                  className="baric-range"
                  min={20}
                  max={100}
                  step={5}
                  value={Math.round(cloudOpacity * 100)}
                  aria-valuetext={`${Math.round(cloudOpacity * 100)} percent`}
                  onChange={(e) => {
                    onChangeCloudOpacity(Number(e.target.value) / 100);
                    if (satelliteMode === 'off') onChangeSatelliteMode('clouds');
                  }}
                />
              </div>
            </div>

            <div className="setting-group">
              <div className="setting-label-row">
                <span className="setting-label">3D Globe &amp; Relief</span>
                {!view3D && <span className="setting-hint-pill">Requires 3D</span>}
              </div>
              <div className="setting-label-row">
                <span className="setting-label">3D Terrain Relief</span>
                <button
                  type="button"
                  className={`chip-toggle ${view3D ? 'is-on' : ''}`}
                  onClick={onCycleTerrainExaggeration}
                  title="Cycle 3D mountain height exaggeration (1.0×, 1.35×, 2.2×)"
                >
                  {terrainExaggeration.toFixed(terrainExaggeration % 1 === 0 ? 0 : 2)}× Relief
                </button>
              </div>
              <div className="setting-label-row">
                <span className="setting-label">3D City Buildings</span>
                <button
                  type="button"
                  className={`chip-toggle ${buildings3D ? 'is-on' : ''}`}
                  onClick={onToggleBuildings3D}
                  aria-pressed={buildings3D}
                  title="Show subtle translucent 3D building skylines at city zoom when 3D is active"
                >
                  {buildings3D ? 'On (3D)' : 'Off'}
                </button>
              </div>
              <div className="setting-label-row">
                <span className="setting-label">3D Storm Heights</span>
                <button
                  type="button"
                  className={`chip-toggle ${stormRelief3D ? 'is-on' : ''}`}
                  onClick={onToggleStormRelief3D}
                  aria-pressed={stormRelief3D}
                  title="Sculpt 3D radar storm decks across the US using live NOAA 1 km Enhanced Echo Tops (conus_neet_v18) when 3D is active"
                >
                  {stormRelief3D ? 'Measured (US)' : 'Flat'}
                </button>
              </div>
              <div className="setting-label-row">
                <span className="setting-label">Estimated 3D Relief</span>
                <button
                  type="button"
                  className={`chip-toggle ${estimatedRelief3D ? 'is-on' : ''}`}
                  onClick={onToggleEstimatedRelief3D}
                  aria-pressed={estimatedRelief3D}
                  title="Outside NOAA measured Echo Tops coverage (Canada, Europe, Japan, Global) & HRRR forecasts, estimate 3D storm relief from reflectivity"
                >
                  {estimatedRelief3D ? 'Est. Outside US' : 'Off (Measured Only)'}
                </button>
              </div>
            </div>

            <div className="setting-group">
              <span className="setting-label">Radar &amp; Severe Overlays</span>
              <div className="setting-label-row">
                <span className="setting-label">Winter Precip Type</span>
                <button
                  type="button"
                  className={`chip-toggle ${winterPrecip ? 'is-on' : ''}`}
                  onClick={onToggleWinterPrecip}
                  aria-pressed={winterPrecip}
                  title="Distinguish Rain, Snow, Wintry Mix, and Freezing Rain in Unified & Future Radar"
                >
                  {winterPrecip ? 'Rain · Snow · Ice' : 'Pure Reflectivity'}
                </button>
              </div>
              <div className="setting-label-row">
                <span className="setting-label">Radar Detail</span>
                <button
                  type="button"
                  className={`chip-toggle ${smoothRadar ? 'is-on' : ''}`}
                  onClick={onToggleSmooth}
                  aria-pressed={smoothRadar}
                  title="Smooth radar texture interpolation vs. crisp unsmoothed native radar gates"
                >
                  {smoothRadar ? 'Smooth' : 'Crisp Raw'}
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
                  aria-label={`${stormBloom ? 'On' : 'Off'} — Severe-Core Bloom`}
                  title="Subtle GPU glow halo around intense >= 45 dBZ cores in Dark mode"
                >
                  {stormBloom ? 'On' : 'Off'}
                </button>
              </div>
              <div className="setting-label-row">
                <span className="setting-label">Distance &amp; Storm ETA</span>
                <button
                  type="button"
                  className={`chip-toggle ${measureMode ? 'is-on' : ''}`}
                  onClick={() => {
                    onToggleMeasureMode();
                    const pop = document.getElementById('baric-settings-popover') as
                      | (HTMLElement & { hidePopover?: () => void })
                      | null;
                    pop?.hidePopover?.();
                  }}
                  aria-pressed={measureMode}
                  title="Measure distance, bearing & storm arrival ETA between two map points (M)"
                >
                  <Ruler size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
                  {measureMode ? 'Measuring' : 'Measure'}
                  {!measureMode && <span className="kbd-hint"> (M)</span>}
                </button>
              </div>
              <div className="setting-label-row">
                <span className="setting-label">NEXRAD Storm Tracks</span>
                <button
                  type="button"
                  className={`chip-toggle ${stormTracksEnabled ? 'is-on' : ''}`}
                  onClick={onToggleStormTracks}
                  aria-pressed={stormTracksEnabled}
                  title="Live NEXRAD storm motion cones (+15m–45m), hail size, Mesocyclone & TVS markers (T)"
                >
                  <Compass size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
                  {stormTracksEnabled ? 'Active' : 'Off'}
                  <span className="kbd-hint"> (T)</span>
                </button>
              </div>
              <div className="setting-label-row">
                <span className="setting-label">GOES GLM Lightning</span>
                <button
                  type="button"
                  className={`chip-toggle is-lightning ${lightningEnabled ? 'is-on' : ''}`}
                  onClick={onToggleLightning}
                  aria-pressed={lightningEnabled}
                  title="Live GOES-19 / GOES-18 GLM 5-min Flash Extent Density lightning overlay (L)"
                >
                  <Zap size={12} aria-hidden="true" style={{ marginRight: 4, verticalAlign: -1 }} />
                  {lightningEnabled ? 'Live' : 'Off'}
                  <span className="kbd-hint"> (L)</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Tab 3: Feeds & Privacy */}
        <div
          role="tabpanel"
          aria-labelledby="baric-settings-tab-feeds"
          hidden={settingsTab !== 'feeds'}
        >
          <div className="settings-tab-content">
            <div className="setting-group">
              <div className="setting-label-row">
                <span className="setting-label">Anonymous Error Reporting</span>
                <button
                  type="button"
                  className={`chip-toggle ${telemetryEnabled ? 'is-on' : ''}`}
                  onClick={onToggleTelemetry}
                  aria-pressed={telemetryEnabled}
                  aria-label={`${telemetryEnabled ? 'On' : 'Off'} — Anonymous Error Reporting`}
                  title="Send anonymized crash & upstream outage counts to Baric Ops (zero location or personal data)"
                >
                  {telemetryEnabled ? 'On' : 'Off'}
                </button>
              </div>
              <p className="sat-mode-desc">
                Logs anonymized crash &amp; feed outage counts to auto-detect upstream breaks — zero
                location or personal data.
              </p>
              {systemHealth && systemHealth.upstreams.length > 0 && (
                <details className="settings-health-details">
                  <summary className="settings-health-row">
                    <span
                      className={`health-dot ${systemHealth.ok ? 'is-ok' : 'is-degraded'}`}
                      aria-hidden="true"
                    />
                    <span className="settings-health-text">
                      {systemHealth.ok
                        ? `${systemHealth.upstreams.length}/${systemHealth.upstreams.length} Live Feeds Healthy`
                        : `${systemHealth.upstreams.filter((u) => u.ok === 1).length}/${systemHealth.upstreams.length} Feeds Healthy (${systemHealth.upstreams
                            .filter((u) => u.ok !== 1)
                            .map((u) => u.provider)
                            .join(', ')})`}
                    </span>
                  </summary>
                  <ul className="health-upstream-list">
                    {systemHealth.upstreams.map((u) => (
                      <li key={u.provider}>
                        <span className="health-up-name">
                          <span
                            className={`health-dot ${u.ok === 1 ? 'is-ok' : 'is-degraded'}`}
                            aria-hidden="true"
                          />
                          {u.provider}
                        </span>
                        <span className="mono-val">
                          {u.ok === 1
                            ? u.latency_ms
                              ? `${u.latency_ms}ms`
                              : 'OK'
                            : `HTTP ${u.status_code || 'Err'}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>

            <details className="sources-details" open>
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
                Browser-direct open government &amp; academic feeds (plus Mapterhorn 3D terrain
                DEM) — optional anonymous outage counts &amp; encrypted push, zero accounts or ad
                tracking.
              </p>
            </details>
          </div>
        </div>
      </div>
    </header>
  );
}
