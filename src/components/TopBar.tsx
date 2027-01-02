import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import type {
  AirQualityMode,
  BasemapStyle,
  ColorSchemePreference,
  PaletteId,
  PrecipAccumMode,
  RadarStation,
  RegionPreset,
  SatelliteMode,
  SavedLocation,
  SearchResult,
  UnitPreferences,
  WindAltitude,
} from '../types/radar';
import { ActionsRail } from './topbar/ActionsRail';
import { SearchCluster } from './topbar/SearchCluster';

const LazySettingsPopover = lazy(() => import('./topbar/SettingsPopover'));
const LazyMobileLayersSheet = lazy(() => import('./topbar/MobileLayersSheet'));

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
  colorSchemePref: ColorSchemePreference;
  systemPrefersDark: boolean;
  onChangeColorScheme: (pref: ColorSchemePreference) => void;
  basemap: BasemapStyle;
  basemapLoading?: boolean;
  onChangeBasemap: (style: BasemapStyle) => void;
  onCycleBasemap: () => void;
  units: UnitPreferences;
  onChangeUnits: (u: UnitPreferences) => void;
  palette: PaletteId;
  onChangePalette: (p: PaletteId) => void;
  radarOpacity: number;
  onChangeOpacity: (v: number) => void;
  cloudOpacity: number;
  onChangeCloudOpacity: (v: number) => void;
  smoothRadar: boolean;
  onToggleSmooth: () => void;
  autoHiRes: boolean;
  onToggleAutoHiRes: () => void;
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
    colorSchemePref,
    systemPrefersDark,
    onChangeColorScheme,
    basemap,
    basemapLoading = false,
    onChangeBasemap,
    onCycleBasemap,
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
    autoHiRes,
    onToggleAutoHiRes,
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

  const settingsPopoverRef = useRef<HTMLDivElement | null>(null);
  const layersSheetRef = useRef<HTMLDivElement | null>(null);
  const [settingsMounted, setSettingsMounted] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [layersMounted, setLayersMounted] = useState(false);

  useEffect(() => {
    const pop = settingsPopoverRef.current;
    if (!pop) return undefined;
    const onToggle = (ev: Event) => {
      const open = (ev as ToggleEvent).newState === 'open';
      document.documentElement.classList.toggle('baric-settings-open', open);
      setSettingsOpen(open);
      if (open) {
        setSettingsMounted(true);
      }
    };
    pop.addEventListener('toggle', onToggle);
    return () => {
      pop.removeEventListener('toggle', onToggle);
      document.documentElement.classList.remove('baric-settings-open');
    };
  }, []);

  useEffect(() => {
    const sheet = layersSheetRef.current;
    if (!sheet) return undefined;
    const onToggle = (ev: Event) => {
      const open = (ev as ToggleEvent).newState === 'open';
      document.documentElement.classList.toggle('baric-layers-open', open);
      if (open) setLayersMounted(true);
    };
    sheet.addEventListener('toggle', onToggle);
    return () => {
      sheet.removeEventListener('toggle', onToggle);
      document.documentElement.classList.remove('baric-layers-open');
    };
  }, []);

  const hideSettingsPopover = () => {
    settingsPopoverRef.current?.hidePopover?.();
  };

  const hideLayersSheet = () => {
    layersSheetRef.current?.hidePopover?.();
  };

  return (
    <header className="baric-topbar" aria-label="Primary controls">
      <SearchCluster
        statusLabel={statusLabel}
        isLoading={isLoading}
        stations={stations}
        savedLocations={savedLocations}
        activeRegionId={activeRegionId}
        hasUserLocation={hasUserLocation}
        locating={locating}
        onSelectSavedLocation={onSelectSavedLocation}
        onRemoveSavedLocation={onRemoveSavedLocation}
        onSelectRegion={onSelectRegion}
        onSelectSearchResult={onSelectSearchResult}
        onLocateMe={onLocateMe}
      />

      <ActionsRail
        satelliteMode={satelliteMode}
        onToggleClouds={onToggleClouds}
        onCycleSatelliteMode={onCycleSatelliteMode}
        windEnabled={windEnabled}
        windAltitude={windAltitude}
        onToggleWind={onToggleWind}
        onCycleWindAltitude={onCycleWindAltitude}
        isobarsEnabled={isobarsEnabled}
        onToggleIsobars={onToggleIsobars}
        tempEnabled={tempEnabled}
        onToggleTemp={onToggleTemp}
        wavesEnabled={wavesEnabled}
        onToggleWaves={onToggleWaves}
        alertsCount={alertsCount}
        alertsEnabled={alertsEnabled}
        onToggleAlerts={onToggleAlerts}
        view3D={view3D}
        onToggle3D={onToggle3D}
        basemap={basemap}
        basemapLoading={basemapLoading}
        onCycleBasemap={onCycleBasemap}
        proMode={proMode}
        onTogglePro={onTogglePro}
        onShareView={onShareView}
        personalAlertsCount={personalAlertsCount}
        alertCenterOpen={alertCenterOpen}
        onToggleAlertCenter={onToggleAlertCenter}
      />

      <div
        ref={settingsPopoverRef}
        id="baric-settings-popover"
        popover="auto"
        role="dialog"
        aria-labelledby="baric-settings-title"
        className="settings-popover glass-surface"
      >
        {settingsMounted && (
          <Suspense fallback={null}>
            <LazySettingsPopover
              isOpen={settingsOpen}
              onHidePopover={hideSettingsPopover}
              colorSchemePref={colorSchemePref}
              systemPrefersDark={systemPrefersDark}
              onChangeColorScheme={onChangeColorScheme}
              basemap={basemap}
              onChangeBasemap={onChangeBasemap}
              units={units}
              onChangeUnits={onChangeUnits}
              radarOpacity={radarOpacity}
              onChangeOpacity={onChangeOpacity}
              palette={palette}
              onChangePalette={onChangePalette}
              activeRegionId={activeRegionId}
              onSelectRegion={onSelectRegion}
              canInstallPwa={canInstallPwa}
              isStandalonePwa={isStandalonePwa}
              onInstallPwa={onInstallPwa}
              satelliteMode={satelliteMode}
              onChangeSatelliteMode={onChangeSatelliteMode}
              proMode={proMode}
              cloudOpacity={cloudOpacity}
              onChangeCloudOpacity={onChangeCloudOpacity}
              view3D={view3D}
              terrainExaggeration={terrainExaggeration}
              onCycleTerrainExaggeration={onCycleTerrainExaggeration}
              buildings3D={buildings3D}
              onToggleBuildings3D={onToggleBuildings3D}
              stormRelief3D={stormRelief3D}
              onToggleStormRelief3D={onToggleStormRelief3D}
              estimatedRelief3D={estimatedRelief3D}
              onToggleEstimatedRelief3D={onToggleEstimatedRelief3D}
              winterPrecip={winterPrecip}
              onToggleWinterPrecip={onToggleWinterPrecip}
              smoothRadar={smoothRadar}
              onToggleSmooth={onToggleSmooth}
              autoHiRes={autoHiRes}
              onToggleAutoHiRes={onToggleAutoHiRes}
              liquidFlow={liquidFlow}
              onToggleLiquidFlow={onToggleLiquidFlow}
              stormBloom={stormBloom}
              onToggleStormBloom={onToggleStormBloom}
              measureMode={measureMode}
              onToggleMeasureMode={onToggleMeasureMode}
              stormTracksEnabled={stormTracksEnabled}
              onToggleStormTracks={onToggleStormTracks}
              lightningEnabled={lightningEnabled}
              onToggleLightning={onToggleLightning}
              tempEnabled={tempEnabled}
              onToggleTemp={onToggleTemp}
              wavesEnabled={wavesEnabled}
              onToggleWaves={onToggleWaves}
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
              telemetryEnabled={telemetryEnabled}
              onToggleTelemetry={onToggleTelemetry}
            />
          </Suspense>
        )}
      </div>

      <div
        ref={layersSheetRef}
        id="baric-mobile-layers-sheet"
        popover="auto"
        role="dialog"
        aria-labelledby="baric-layers-title"
        className="mobile-layers-sheet glass-surface"
      >
        {layersMounted && (
          <Suspense fallback={null}>
            <LazyMobileLayersSheet
              satelliteMode={satelliteMode}
              onToggleClouds={onToggleClouds}
              onCycleSatelliteMode={onCycleSatelliteMode}
              windEnabled={windEnabled}
              windAltitude={windAltitude}
              onToggleWind={onToggleWind}
              onCycleWindAltitude={onCycleWindAltitude}
              isobarsEnabled={isobarsEnabled}
              onToggleIsobars={onToggleIsobars}
              tempEnabled={tempEnabled}
              onToggleTemp={onToggleTemp}
              wavesEnabled={wavesEnabled}
              onToggleWaves={onToggleWaves}
              alertsCount={alertsCount}
              alertsEnabled={alertsEnabled}
              onToggleAlerts={onToggleAlerts}
              view3D={view3D}
              onToggle3D={onToggle3D}
              basemap={basemap}
              basemapLoading={basemapLoading}
              onCycleBasemap={onCycleBasemap}
              proMode={proMode}
              onTogglePro={onTogglePro}
              onShareView={onShareView}
              onHideSheet={hideLayersSheet}
            />
          </Suspense>
        )}
      </div>
    </header>
  );
}
