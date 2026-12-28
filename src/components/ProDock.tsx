import { useMemo, useState } from 'react';
import { PanelLeftClose, Radio, SlidersHorizontal, X } from 'lucide-react';
import { haversineKm } from '../data/stations';
import { getUniqueElevations } from '../nexrad/level2Parser';
import type { Level2ScanRef } from '../nexrad/s3Client';
import type {
  AirQualityMode,
  CompositeMode,
  Level2Volume,
  OverlayState,
  PaletteId,
  PrecipAccumMode,
  RadarStation,
  SingleSiteProduct,
  StormMotionVector,
  TdwrProduct,
  UnitPreferences,
  WindAltitude,
} from '../types/radar';
import { OverlayAndCompositeSections } from './prodock/OverlayAndCompositeSections';
import { ProCollapsedBar } from './prodock/ProCollapsedBar';
import { SingleSiteControls } from './prodock/SingleSiteControls';
import { StationBrowserSection, type StationWithDist } from './prodock/StationBrowserSection';

interface ProDockProps {
  isOpen: boolean;
  onToggleOpen: () => void;
  onExitPro: () => void;
  compositeMode: CompositeMode;
  onChangeCompositeMode: (m: CompositeMode) => void;
  palette: PaletteId;
  onChangePalette: (p: PaletteId) => void;
  overlays: OverlayState;
  onUpdateOverlays: (patch: Partial<OverlayState>) => void;
  stormSevereCount?: number;
  windEnabled: boolean;
  onToggleWind: () => void;
  windAltitude: WindAltitude;
  onChangeWindAltitude: (alt: WindAltitude) => void;
  isobarsEnabled: boolean;
  onToggleIsobars: () => void;
  frontsEnabled: boolean;
  onToggleFronts: () => void;
  metarsEnabled: boolean;
  onToggleMetars: () => void;
  snotelEnabled: boolean;
  onToggleSnotel: () => void;
  airQualityMode: AirQualityMode;
  onCycleAirQuality: () => void;
  precipAccumMode: PrecipAccumMode;
  onCyclePrecipAccum: () => void;
  tropicalEnabled: boolean;
  onToggleTropical: () => void;
  tempEnabled: boolean;
  onToggleTemp: () => void;
  wavesEnabled: boolean;
  onToggleWaves: () => void;
  measureMode: boolean;
  onToggleMeasureMode: () => void;
  futureEnabled: boolean;
  onToggleFuture: () => void;
  liquidFlow: boolean;
  onToggleLiquidFlow: () => void;
  minDbz: number;
  onChangeMinDbz: (dbz: number) => void;
  stormBloom: boolean;
  onToggleStormBloom: () => void;
  stations: RadarStation[];
  mapCenter: [number, number];
  units: UnitPreferences;
  selectedStation: RadarStation | null;
  onSelectStation: (station: RadarStation | null) => void;
  level2Volume: Level2Volume | null;
  level2Scans: Level2ScanRef[];
  level2Volumes: Record<string, Level2Volume>;
  level2ActiveIndex: number;
  level2LoadingScanKey: string | null;
  level2Status: string | null;
  level2Error: string | null;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onSelectScanKey: (key: string) => void;
  selectedMoment: SingleSiteProduct;
  onSelectMoment: (m: SingleSiteProduct) => void;
  selectedElevationDeg: number;
  onSelectElevationDeg: (deg: number) => void;
  splitView: boolean;
  onToggleSplitView: () => void;
  secondaryMoment: SingleSiteProduct;
  stormMotion: StormMotionVector;
  onChangeStormMotion: (patch: Partial<Pick<StormMotionVector, 'fromDeg' | 'speedKt'>>) => void;
  onResetStormMotionAuto: () => void;
  rhiMode: boolean;
  onToggleRhi: () => void;
  volumetric3D: boolean;
  onToggleVolumetric3D: () => void;
  volCutoffDbz: number;
  onChangeVolCutoffDbz: (dbz: number) => void;
  volExaggeration: number;
  onChangeVolExaggeration: (exag: number) => void;
  volDensity: number;
  onChangeVolDensity: (dens: number) => void;
  tdwrProduct: TdwrProduct;
  onSelectTdwrProduct: (p: TdwrProduct) => void;
}

function stationMatchesQuery(station: RadarStation, q: string): boolean {
  if (!q) return true;
  return (
    station.id.toLowerCase().includes(q) ||
    station.name.toLowerCase().includes(q) ||
    station.state.toLowerCase().includes(q) ||
    station.stationType.toLowerCase().includes(q) ||
    `${station.name} ${station.state}`.toLowerCase().includes(q)
  );
}

function filterAndSortStations(
  stationsWithDist: StationWithDist[],
  stationQuery: string,
  stationTypeFilter: 'all' | 'WSR-88D' | 'TDWR',
  stationSort: 'nearest' | 'az',
): StationWithDist[] {
  const q = stationQuery.trim().toLowerCase();
  const list = stationsWithDist.filter(({ station }) => {
    if (stationTypeFilter !== 'all' && station.stationType !== stationTypeFilter) return false;
    return stationMatchesQuery(station, q);
  });
  return list.toSorted((a, b) =>
    stationSort === 'az' ? a.station.id.localeCompare(b.station.id) : a.distKm - b.distKm,
  );
}

function collectVolumeMoments(level2Volume: Level2Volume | null): Set<SingleSiteProduct> {
  const moments = new Set<SingleSiteProduct>();
  if (!level2Volume) return moments;
  for (const t of level2Volume.tilts) {
    for (const m of t.availableMoments) {
      moments.add(m);
      if (m === 'VEL') moments.add('SRV');
    }
  }
  return moments;
}

export function ProDock(props: ProDockProps) {
  const {
    isOpen,
    onToggleOpen,
    onExitPro,
    compositeMode,
    onChangeCompositeMode,
    palette,
    onChangePalette,
    overlays,
    onUpdateOverlays,
    stormSevereCount = 0,
    windEnabled,
    onToggleWind,
    windAltitude,
    onChangeWindAltitude,
    isobarsEnabled,
    onToggleIsobars,
    frontsEnabled,
    onToggleFronts,
    metarsEnabled,
    onToggleMetars,
    snotelEnabled,
    onToggleSnotel,
    airQualityMode,
    onCycleAirQuality,
    precipAccumMode,
    onCyclePrecipAccum,
    tropicalEnabled,
    onToggleTropical,
    tempEnabled,
    onToggleTemp,
    wavesEnabled,
    onToggleWaves,
    measureMode,
    onToggleMeasureMode,
    futureEnabled,
    onToggleFuture,
    liquidFlow,
    onToggleLiquidFlow,
    minDbz,
    onChangeMinDbz,
    stormBloom,
    onToggleStormBloom,
    stations,
    mapCenter,
    units,
    selectedStation,
    onSelectStation,
    level2Volume,
    level2Scans,
    level2Volumes,
    level2ActiveIndex,
    level2LoadingScanKey,
    level2Status,
    level2Error,
    isPlaying,
    onTogglePlay,
    onSelectScanKey,
    selectedMoment,
    onSelectMoment,
    selectedElevationDeg,
    onSelectElevationDeg,
    splitView,
    onToggleSplitView,
    secondaryMoment,
    stormMotion,
    onChangeStormMotion,
    onResetStormMotionAuto,
    rhiMode,
    onToggleRhi,
    volumetric3D,
    onToggleVolumetric3D,
    volCutoffDbz,
    onChangeVolCutoffDbz,
    volExaggeration,
    onChangeVolExaggeration,
    volDensity,
    onChangeVolDensity,
    tdwrProduct,
    onSelectTdwrProduct,
  } = props;

  const [stationQuery, setStationQuery] = useState('');
  const [stationTypeFilter, setStationTypeFilter] = useState<'all' | 'WSR-88D' | 'TDWR'>('all');
  const [stationSort, setStationSort] = useState<'nearest' | 'az'>('nearest');
  const [stationBrowserOpen, setStationBrowserOpen] = useState(false);

  const stationsWithDist = useMemo(() => {
    const [centerLon, centerLat] = mapCenter;
    return stations.map((s) => ({
      station: s,
      distKm: haversineKm(centerLat, centerLon, s.lat, s.lon),
    }));
  }, [stations, mapCenter]);

  const nearestDomes = useMemo(
    () => stationsWithDist.toSorted((a, b) => a.distKm - b.distKm).slice(0, 6),
    [stationsWithDist],
  );

  const stationTypeCounts = useMemo(() => {
    let wsr = 0;
    let tdwr = 0;
    for (const s of stations) {
      if (s.stationType === 'TDWR') tdwr++;
      else wsr++;
    }
    return { all: stations.length, wsr, tdwr };
  }, [stations]);

  const filteredStations = useMemo(
    () => filterAndSortStations(stationsWithDist, stationQuery, stationTypeFilter, stationSort),
    [stationsWithDist, stationQuery, stationTypeFilter, stationSort],
  );

  const showingStationBrowser = stationBrowserOpen || stationQuery.trim().length > 0;
  const uniqueElevs = level2Volume ? getUniqueElevations(level2Volume).slice(0, 8) : [];
  const volumeMoments = collectVolumeMoments(level2Volume);
  const srvControlsVisible = selectedMoment === 'SRV' || (splitView && secondaryMoment === 'SRV');

  const commitPickStation = (st: RadarStation) => {
    onSelectStation(st);
    setStationQuery('');
    setStationBrowserOpen(false);
  };

  if (!isOpen) {
    return (
      <ProCollapsedBar
        measureMode={measureMode}
        selectedStation={selectedStation}
        level2Status={level2Status}
        selectedElevationDeg={selectedElevationDeg}
        selectedMoment={selectedMoment}
        palette={palette}
        level2Volume={level2Volume}
        volumeMoments={volumeMoments}
        tdwrProduct={tdwrProduct}
        volumetric3D={volumetric3D}
        splitView={splitView}
        rhiMode={rhiMode}
        onToggleOpen={onToggleOpen}
        onExitPro={onExitPro}
        onSelectStation={onSelectStation}
        onSelectMoment={onSelectMoment}
        onSelectTdwrProduct={onSelectTdwrProduct}
        onToggleVolumetric3D={onToggleVolumetric3D}
        onToggleSplitView={onToggleSplitView}
        onToggleRhi={onToggleRhi}
      />
    );
  }

  return (
    <aside className="pro-dock glass-surface" aria-label="Nerd meteorology controls">
      <div className="pro-dock-header">
        <span className="pro-dock-heading">
          <SlidersHorizontal size={13} aria-hidden="true" />
          <span>Nerd Controls</span>
        </span>
        <div className="pro-dock-header-actions">
          <button
            type="button"
            className="pro-hide-btn"
            onClick={onToggleOpen}
            aria-label="Hide Nerd controls panel to view full map"
            title="Hide panel (keeps single-site radar & Nerd layers active)"
          >
            <PanelLeftClose size={13} aria-hidden="true" />
            <span>Hide</span>
          </button>
          <button
            type="button"
            className="icon-mini-btn"
            onClick={onExitPro}
            aria-label="Exit Nerd Mode"
            title="Exit Nerd Mode"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="pro-section">
        <div className="pro-section-head">
          <span className="pro-section-title">
            <Radio size={14} aria-hidden="true" />
            Single-Site Raw Radar
          </span>
          {selectedStation ? (
            <div className="pro-section-actions">
              <button
                type="button"
                className="text-action-btn"
                onClick={() => setStationBrowserOpen((v) => !v)}
                aria-expanded={showingStationBrowser}
              >
                {showingStationBrowser ? 'Done' : 'Switch'}
              </button>
              <button
                type="button"
                className="text-action-btn"
                onClick={() => {
                  setStationBrowserOpen(false);
                  setStationQuery('');
                  onSelectStation(null);
                }}
              >
                <X size={13} aria-hidden="true" /> Exit
              </button>
            </div>
          ) : (
            <span className="micro-badge">{stations.length} US Domes</span>
          )}
        </div>

        <StationBrowserSection
          stationsCount={stations.length}
          selectedStation={selectedStation}
          stationQuery={stationQuery}
          onChangeStationQuery={setStationQuery}
          stationTypeFilter={stationTypeFilter}
          onChangeStationTypeFilter={setStationTypeFilter}
          stationSort={stationSort}
          onToggleStationSort={() => setStationSort((s) => (s === 'nearest' ? 'az' : 'nearest'))}
          stationTypeCounts={stationTypeCounts}
          showingStationBrowser={showingStationBrowser}
          onToggleStationBrowser={() => {
            if (showingStationBrowser) {
              setStationBrowserOpen(false);
              setStationQuery('');
            } else {
              setStationBrowserOpen(true);
            }
          }}
          filteredStations={filteredStations}
          nearestDomes={nearestDomes}
          units={units}
          onPickStation={commitPickStation}
        />

        {selectedStation && (
          <SingleSiteControls
            selectedStation={selectedStation}
            palette={palette}
            level2Volume={level2Volume}
            level2Scans={level2Scans}
            level2Volumes={level2Volumes}
            level2ActiveIndex={level2ActiveIndex}
            level2LoadingScanKey={level2LoadingScanKey}
            level2Status={level2Status}
            level2Error={level2Error}
            isPlaying={isPlaying}
            onTogglePlay={onTogglePlay}
            onSelectScanKey={onSelectScanKey}
            selectedMoment={selectedMoment}
            onSelectMoment={onSelectMoment}
            selectedElevationDeg={selectedElevationDeg}
            onSelectElevationDeg={onSelectElevationDeg}
            uniqueElevs={uniqueElevs}
            volumeMoments={volumeMoments}
            srvControlsVisible={srvControlsVisible}
            splitView={splitView}
            onToggleSplitView={onToggleSplitView}
            stormMotion={stormMotion}
            onChangeStormMotion={onChangeStormMotion}
            onResetStormMotionAuto={onResetStormMotionAuto}
            rhiMode={rhiMode}
            onToggleRhi={onToggleRhi}
            volumetric3D={volumetric3D}
            onToggleVolumetric3D={onToggleVolumetric3D}
            volCutoffDbz={volCutoffDbz}
            onChangeVolCutoffDbz={onChangeVolCutoffDbz}
            volExaggeration={volExaggeration}
            onChangeVolExaggeration={onChangeVolExaggeration}
            volDensity={volDensity}
            onChangeVolDensity={onChangeVolDensity}
            tdwrProduct={tdwrProduct}
            onSelectTdwrProduct={onSelectTdwrProduct}
          />
        )}
      </div>

      <OverlayAndCompositeSections
        compositeMode={compositeMode}
        onChangeCompositeMode={onChangeCompositeMode}
        palette={palette}
        onChangePalette={onChangePalette}
        overlays={overlays}
        onUpdateOverlays={onUpdateOverlays}
        stormSevereCount={stormSevereCount}
        windEnabled={windEnabled}
        onToggleWind={onToggleWind}
        windAltitude={windAltitude}
        onChangeWindAltitude={onChangeWindAltitude}
        isobarsEnabled={isobarsEnabled}
        onToggleIsobars={onToggleIsobars}
        frontsEnabled={frontsEnabled}
        onToggleFronts={onToggleFronts}
        metarsEnabled={metarsEnabled}
        onToggleMetars={onToggleMetars}
        snotelEnabled={snotelEnabled}
        onToggleSnotel={onToggleSnotel}
        airQualityMode={airQualityMode}
        onCycleAirQuality={onCycleAirQuality}
        precipAccumMode={precipAccumMode}
        onCyclePrecipAccum={onCyclePrecipAccum}
        tropicalEnabled={tropicalEnabled}
        onToggleTropical={onToggleTropical}
        tempEnabled={tempEnabled}
        onToggleTemp={onToggleTemp}
        wavesEnabled={wavesEnabled}
        onToggleWaves={onToggleWaves}
        measureMode={measureMode}
        onToggleMeasureMode={onToggleMeasureMode}
        futureEnabled={futureEnabled}
        onToggleFuture={onToggleFuture}
        liquidFlow={liquidFlow}
        onToggleLiquidFlow={onToggleLiquidFlow}
        minDbz={minDbz}
        onChangeMinDbz={onChangeMinDbz}
        stormBloom={stormBloom}
        onToggleStormBloom={onToggleStormBloom}
      />
    </aside>
  );
}
