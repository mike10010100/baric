import { useEffect, useRef, useState } from 'react';
import { Crosshair, Globe2, MapPin, Radio, Search, Star, X } from 'lucide-react';
import { REGION_PRESETS } from '../../data/regions';
import { searchLocations } from '../../providers/weather';
import type { RadarStation, RegionPreset, SavedLocation, SearchResult } from '../../types/radar';

interface SearchClusterProps {
  statusLabel: string;
  isLoading: boolean;
  stations: RadarStation[];
  savedLocations: SavedLocation[];
  activeRegionId: string;
  hasUserLocation: boolean;
  locating: boolean;
  onSelectSavedLocation: (loc: SavedLocation) => void;
  onRemoveSavedLocation: (id: string) => void;
  onSelectRegion: (region: RegionPreset) => void;
  onSelectSearchResult: (result: SearchResult) => void;
  onLocateMe: () => void;
}

function BrandMark(props: { statusLabel: string; isLoading: boolean }) {
  const { statusLabel, isLoading } = props;
  return (
    <div className="brand-mark" title="Baric — Open Multi-Agency Weather Radar (baric.app)">
      <svg className="brand-svg" viewBox="0 0 32 32" fill="none" aria-hidden="true">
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
  );
}

function EmptySearchMenu(props: {
  showingSavedList: boolean;
  savedLocations: SavedLocation[];
  activeResultIdx: number;
  activeRegionId: string;
  onHighlightIdx: (idx: number) => void;
  onSelectSaved: (loc: SavedLocation) => void;
  onRemoveSaved: (id: string) => void;
  onSelectRegion: (region: RegionPreset) => void;
}) {
  const {
    showingSavedList,
    savedLocations,
    activeResultIdx,
    activeRegionId,
    onHighlightIdx,
    onSelectSaved,
    onRemoveSaved,
    onSelectRegion,
  } = props;

  return (
    <div
      className="floating-menu search-results saved-places-menu"
      role="region"
      aria-label="Saved places and quick region jump"
    >
      {showingSavedList && (
        <>
          <div className="menu-heading">Saved Places</div>
          <ul
            id="baric-search-listbox"
            role="listbox"
            aria-label="Saved places"
            className="saved-places-list"
          >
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
                  className={`menu-row saved-place-btn ${
                    idx === activeResultIdx ? 'is-highlighted' : ''
                  }`}
                  onMouseEnter={() => onHighlightIdx(idx)}
                  onClick={() => onSelectSaved(loc)}
                >
                  <Star
                    size={14}
                    className="row-icon saved-star"
                    fill="currentColor"
                    aria-hidden="true"
                  />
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
                    onRemoveSaved(loc.id);
                  }}
                  aria-label={`Remove ${loc.name} from saved places`}
                  title="Remove saved place"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <div className="menu-section-divider" aria-hidden="true" />
        </>
      )}
      <div className="menu-heading quick-jump-heading">
        <Globe2 size={12} aria-hidden="true" />
        <span>Jump to Region</span>
      </div>
      <div className="menu-sub-hint">Radar feeds auto-switch as you pan</div>
      <div className="quick-jump-grid" role="group" aria-label="Jump to region">
        {REGION_PRESETS.map((r) => (
          <button
            key={r.id}
            type="button"
            className={`quick-jump-chip ${r.id === activeRegionId ? 'is-active' : ''}`}
            aria-current={r.id === activeRegionId ? 'location' : undefined}
            onClick={() => onSelectRegion(r)}
          >
            <span>{r.shortLabel}</span>
            {r.badge && <span className="quick-jump-badge">{r.badge}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

function SearchResultsMenu(props: {
  results: SearchResult[];
  activeResultIdx: number;
  onHighlightIdx: (idx: number) => void;
  onSelectResult: (item: SearchResult) => void;
}) {
  const { results, activeResultIdx, onHighlightIdx, onSelectResult } = props;

  return (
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
            onMouseEnter={() => onHighlightIdx(idx)}
            onClick={() => onSelectResult(item)}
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
            {item.kind === 'station' && <span className="micro-badge">Radar Dome</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

function isEditableElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable
  );
}

function deriveSearchUiState(
  searchOpen: boolean,
  query: string,
  resultsCount: number,
  savedCount: number,
  activeResultIdx: number,
) {
  const showingEmptyMenu = searchOpen && !query.trim();
  const showingSavedList = showingEmptyMenu && savedCount > 0;
  const showingResults = searchOpen && query.trim().length > 0 && resultsCount > 0;
  const searchDropdownVisible = showingResults || showingEmptyMenu;
  const hasSearchListbox = showingResults || showingSavedList;
  const searchListCount = showingResults ? resultsCount : showingSavedList ? savedCount : 0;
  const activeOptionId =
    hasSearchListbox && activeResultIdx >= 0 && activeResultIdx < searchListCount
      ? `baric-search-opt-${activeResultIdx}`
      : undefined;

  return {
    showingEmptyMenu,
    showingSavedList,
    showingResults,
    searchDropdownVisible,
    hasSearchListbox,
    searchListCount,
    activeOptionId,
  };
}

export function SearchCluster(props: SearchClusterProps) {
  const {
    statusLabel,
    isLoading,
    stations,
    savedLocations,
    activeRegionId,
    hasUserLocation,
    locating,
    onSelectSavedLocation,
    onRemoveSavedLocation,
    onSelectRegion,
    onSelectSearchResult,
    onLocateMe,
  } = props;

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const [activeResultIdx, setActiveResultIdx] = useState(-1);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const clusterRef = useRef<HTMLDivElement | null>(null);

  // Global "/" shortcut focuses search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      if (e.key === '/' && !isEditableElement(active)) {
        e.preventDefault();
        setMobileExpanded(true);
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        setMobileExpanded(false);
        searchInputRef.current?.blur();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Dismiss search dropdown on outside click or focus leaving search cluster
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (clusterRef.current && !clusterRef.current.contains(target)) {
        setSearchOpen(false);
        setMobileExpanded(false);
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (target && clusterRef.current && !clusterRef.current.contains(target)) {
        setSearchOpen(false);
        setMobileExpanded(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, []);

  // Debounced search against local radar stations + Open-Meteo geocoder
  useEffect(() => {
    if (!query.trim()) return undefined;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      searchLocations(query, stations, ctrl.signal)
        .then((items) => {
          if (!ctrl.signal.aborted) {
            setResults(items);
            setActiveResultIdx(-1);
            setSearchOpen(true);
          }
        })
        .catch(() => {});
    }, 180);

    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, stations]);

  const {
    showingEmptyMenu,
    showingSavedList,
    showingResults,
    searchDropdownVisible,
    hasSearchListbox,
    searchListCount,
    activeOptionId,
  } = deriveSearchUiState(
    searchOpen,
    query,
    results.length,
    savedLocations.length,
    activeResultIdx,
  );

  const closeSearch = (clearQuery: boolean) => {
    setSearchOpen(false);
    setMobileExpanded(false);
    if (clearQuery) setQuery('');
    setActiveResultIdx(-1);
    searchInputRef.current?.blur();
  };

  const commitSearchResult = (item: SearchResult) => {
    onSelectSearchResult(item);
    closeSearch(true);
  };

  const commitSavedLocation = (loc: SavedLocation) => {
    onSelectSavedLocation(loc);
    closeSearch(false);
  };

  const commitQuickJumpRegion = (region: RegionPreset) => {
    onSelectRegion(region);
    closeSearch(false);
  };

  const handleEnterKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (showingResults) {
      e.preventDefault();
      const target = results[activeResultIdx >= 0 ? activeResultIdx : 0];
      if (target) commitSearchResult(target);
      return;
    }
    if (showingSavedList && activeResultIdx >= 0 && savedLocations[activeResultIdx]) {
      e.preventDefault();
      commitSavedLocation(savedLocations[activeResultIdx]);
    }
  };

  const handleArrowDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!searchOpen) {
      setSearchOpen(true);
      if (results.length > 0 || (!query.trim() && savedLocations.length > 0)) {
        setActiveResultIdx(0);
      }
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (searchListCount > 0) {
      e.preventDefault();
      e.stopPropagation();
      setActiveResultIdx((prev) => (prev + 1) % searchListCount);
    }
  };

  const handleBoundaryKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' && searchListCount > 0) {
      e.preventDefault();
      e.stopPropagation();
      setActiveResultIdx((prev) => (prev <= 0 ? searchListCount - 1 : prev - 1));
      return true;
    }
    if ((e.key === 'Home' || e.key === 'End') && hasSearchListbox && searchListCount > 0) {
      e.preventDefault();
      setActiveResultIdx(e.key === 'Home' ? 0 : searchListCount - 1);
      return true;
    }
    return false;
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      handleArrowDown(e);
      return;
    }
    if (handleBoundaryKey(e)) return;
    if (e.key === 'Enter') {
      handleEnterKey(e);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSearch(false);
    }
  };

  const locateTitle = hasUserLocation
    ? 'Re-center on your location & open local forecast'
    : 'Locate me on map';

  return (
    <div
      ref={clusterRef}
      className={`glass-pill brand-search-cluster ${mobileExpanded ? 'is-mobile-search-open' : ''}`}
    >
      <BrandMark statusLabel={statusLabel} isLoading={isLoading} />

      <button
        type="button"
        className="icon-btn mobile-search-trigger"
        onClick={() => {
          setMobileExpanded(true);
          setSearchOpen(true);
          window.requestAnimationFrame(() => searchInputRef.current?.focus());
        }}
        aria-label="Open location search"
        title="Search city, ZIP, or radar (/)"
      >
        <Search size={16} aria-hidden="true" />
      </button>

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
          onChange={(e) => {
            const next = e.target.value;
            setQuery(next);
            setActiveResultIdx(-1);
            if (!next.trim()) setResults([]);
          }}
          onKeyDown={handleSearchKeyDown}
          onFocus={() => setSearchOpen(true)}
          placeholder="City, ZIP, radar…"
          aria-label="Search city, ZIP code, or radar station"
          aria-autocomplete="list"
          aria-expanded={searchDropdownVisible}
          aria-controls={hasSearchListbox ? 'baric-search-listbox' : undefined}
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

        {showingEmptyMenu && (
          <EmptySearchMenu
            showingSavedList={showingSavedList}
            savedLocations={savedLocations}
            activeResultIdx={activeResultIdx}
            activeRegionId={activeRegionId}
            onHighlightIdx={setActiveResultIdx}
            onSelectSaved={commitSavedLocation}
            onRemoveSaved={onRemoveSavedLocation}
            onSelectRegion={commitQuickJumpRegion}
          />
        )}

        {showingResults && (
          <SearchResultsMenu
            results={results}
            activeResultIdx={activeResultIdx}
            onHighlightIdx={setActiveResultIdx}
            onSelectResult={commitSearchResult}
          />
        )}
      </div>

      <button
        type="button"
        className="icon-btn mobile-search-close-btn"
        onClick={() => closeSearch(false)}
        aria-label="Close search"
        title="Close search"
      >
        <X size={16} aria-hidden="true" />
      </button>

      <button
        type="button"
        className={`icon-btn locate-btn ${hasUserLocation ? 'is-located' : ''} ${
          locating ? 'is-locating' : ''
        }`}
        onClick={onLocateMe}
        title={locateTitle}
        aria-label={locating ? 'Finding my location' : 'Locate me on map'}
      >
        <Crosshair size={16} aria-hidden="true" />
        <span className="show-mobile-lbl">{locating ? 'Finding…' : 'Locate'}</span>
      </button>
    </div>
  );
}
