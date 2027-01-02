import { useCallback, useEffect, useState } from 'react';
import { BASEMAP_ORDER } from '../map/basemap';
import {
  initErrorTelemetry,
  isTelemetryEnabled,
  setTelemetryEnabled,
} from '../providers/telemetry';
import { loadUnitPreferences, saveUnitPreferences } from '../utils/units';
import type {
  BasemapStyle,
  ColorSchemePreference,
  ResolvedTheme,
  UnitPreferences,
} from '../types/radar';

const SCHEME_KEY = 'baric:color-scheme';
const BASEMAP_KEY = 'baric:basemap';
const AUTO_HIRES_KEY = 'baric:auto-hires';
const LEGACY_SCHEME_KEYS = ['oktas:color-scheme', 'radome:color-scheme'] as const;

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export function isRunningStandalone(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.matchMedia?.('(display-mode: fullscreen)').matches ||
    window.matchMedia?.('(display-mode: window-controls-overlay)').matches ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  );
}

function readInitialColorScheme(): ColorSchemePreference {
  try {
    const saved =
      localStorage.getItem(SCHEME_KEY) ??
      localStorage.getItem(LEGACY_SCHEME_KEYS[0]) ??
      localStorage.getItem(LEGACY_SCHEME_KEYS[1]);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // Ignore restricted storage
  }
  return 'system';
}

function readInitialBasemap(): BasemapStyle {
  try {
    const saved = localStorage.getItem(BASEMAP_KEY);
    if (saved === 'vector' || saved === 'satellite' || saved === 'night' || saved === 'earth') {
      return saved;
    }
  } catch {
    // Ignore restricted storage
  }
  return 'vector';
}

function readInitialAutoHiRes(): boolean {
  try {
    return localStorage.getItem(AUTO_HIRES_KEY) !== '0';
  } catch {
    return true;
  }
}

function getSystemPrefersDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
}

export function useThemeAndPreferences(initialBasemap?: BasemapStyle) {
  const [colorSchemePref, setColorSchemePref] =
    useState<ColorSchemePreference>(readInitialColorScheme);
  const [systemDark, setSystemDark] = useState<boolean>(getSystemPrefersDark);
  const resolvedTheme: ResolvedTheme =
    colorSchemePref === 'system' ? (systemDark ? 'dark' : 'light') : colorSchemePref;

  const [basemap, setBasemap] = useState<BasemapStyle>(
    () => initialBasemap ?? readInitialBasemap(),
  );
  const [basemapLoading, setBasemapLoading] = useState(false);
  const [units, setUnits] = useState<UnitPreferences>(loadUnitPreferences);
  const [autoHiRes, setAutoHiRes] = useState<boolean>(readInitialAutoHiRes);
  const [telemetryEnabled, setTelemetryEnabledState] = useState<boolean>(isTelemetryEnabled);
  const [isStandalonePwa, setIsStandalonePwa] = useState<boolean>(isRunningStandalone);
  const [installPromptEvent, setInstallPromptEvent] = useState<BeforeInstallPromptEvent | null>(
    null,
  );

  // Sync <meta name="color-scheme">, <meta name="theme-color">, and localStorage
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) {
      meta.content = colorSchemePref === 'system' ? 'light dark' : colorSchemePref;
    }
    const themeColor = resolvedTheme === 'dark' ? '#060d1a' : '#f4f7fb';
    for (const el of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
      el.content = themeColor;
    }
    try {
      if (colorSchemePref === 'system') localStorage.removeItem(SCHEME_KEY);
      else localStorage.setItem(SCHEME_KEY, colorSchemePref);
    } catch {
      // Ignore storage failures
    }
  }, [colorSchemePref, resolvedTheme]);

  // Persist basemap selection cleanly across visits
  useEffect(() => {
    try {
      if (basemap === 'vector') localStorage.removeItem(BASEMAP_KEY);
      else localStorage.setItem(BASEMAP_KEY, basemap);
    } catch {
      // Ignore storage failures
    }
  }, [basemap]);

  // Persist granular unit preferences across visits
  useEffect(() => {
    saveUnitPreferences(units);
  }, [units]);

  // Listen to system dark mode and cross-tab storage sync
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onMqChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq?.addEventListener('change', onMqChange);

    const onStorage = (e: StorageEvent) => {
      if (e.key === SCHEME_KEY) {
        if (e.newValue === 'dark' || e.newValue === 'light') {
          setColorSchemePref(e.newValue);
        } else {
          setColorSchemePref('system');
        }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      mq?.removeEventListener('change', onMqChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Capture browser PWA install prompt
  useEffect(() => {
    const onBeforeInstall = (ev: Event) => {
      ev.preventDefault();
      setInstallPromptEvent(ev as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstallPromptEvent(null);
      setIsStandalonePwa(true);
    };
    const displayModeQueries = [
      window.matchMedia?.('(display-mode: standalone)'),
      window.matchMedia?.('(display-mode: fullscreen)'),
      window.matchMedia?.('(display-mode: window-controls-overlay)'),
    ].filter((mq): mq is MediaQueryList => Boolean(mq));
    const onDisplayModeChange = () => setIsStandalonePwa(isRunningStandalone());

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    for (const mq of displayModeQueries) mq.addEventListener('change', onDisplayModeChange);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
      for (const mq of displayModeQueries) mq.removeEventListener('change', onDisplayModeChange);
    };
  }, []);

  // Initialize privacy-first anonymous error & outage reporting to Cloudflare Workers Observability
  useEffect(() => initErrorTelemetry(), []);

  const handleCycleBasemap = useCallback(() => {
    setBasemap((cur) => {
      const idx = BASEMAP_ORDER.indexOf(cur);
      return BASEMAP_ORDER[(idx + 1) % BASEMAP_ORDER.length];
    });
  }, []);

  const handleInstallPwa = useCallback(async () => {
    if (!installPromptEvent) return;
    try {
      await installPromptEvent.prompt();
      const choice = await installPromptEvent.userChoice;
      if (choice.outcome === 'accepted') {
        setInstallPromptEvent(null);
      }
    } catch {
      // Ignore cancelled prompt
    }
  }, [installPromptEvent]);

  const handleToggleAutoHiRes = useCallback(() => {
    setAutoHiRes((prev) => {
      const next = !prev;
      try {
        if (next) localStorage.removeItem(AUTO_HIRES_KEY);
        else localStorage.setItem(AUTO_HIRES_KEY, '0');
      } catch {
        // Ignore storage failures
      }
      return next;
    });
  }, []);

  const handleToggleTelemetry = useCallback(() => {
    setTelemetryEnabledState((prev) => {
      const next = !prev;
      setTelemetryEnabled(next);
      return next;
    });
  }, []);

  return {
    colorSchemePref,
    setColorSchemePref,
    systemDark,
    resolvedTheme,
    basemap,
    setBasemap,
    handleCycleBasemap,
    basemapLoading,
    setBasemapLoading,
    units,
    setUnits,
    autoHiRes,
    handleToggleAutoHiRes,
    telemetryEnabled,
    handleToggleTelemetry,
    isStandalonePwa,
    canInstallPwa: !isStandalonePwa && installPromptEvent !== null,
    handleInstallPwa,
  };
}
