import { useEffect, useState } from 'react';
import { Share, X } from 'lucide-react';

const DISMISS_KEY = 'baric:pwa-banner-dismissed';
const DISMISS_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function isDismissedRecently(): boolean {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    return Number.isFinite(ts) && Date.now() - ts < DISMISS_TTL_MS;
  } catch {
    return false;
  }
}

function detectIosBrowser(): boolean {
  const ua = navigator.userAgent || '';
  const isIosUa = /iPad|iPhone|iPod/.test(ua);
  const isIpadOs = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  return isIosUa || isIpadOs;
}

interface InstallBannerProps {
  isStandalonePwa: boolean;
  suppressed: boolean;
  proMode: boolean;
}

/**
 * Subtle iOS/iPadOS-only PWA install hint ("Tap Share -> Add to Home Screen").
 * Android & Desktop Chromium handle installation natively via Chrome's built-in
 * bottom Richer Install sheet and URL-bar install icon without custom overlays.
 */
export function InstallBanner({
  isStandalonePwa,
  suppressed,
  proMode,
}: InstallBannerProps) {
  const [dismissed, setDismissed] = useState<boolean>(isDismissedRecently);
  const [ready, setReady] = useState(false);
  const [isIos] = useState<boolean>(detectIosBrowser);

  useEffect(() => {
    if (!isIos) return;
    const timer = window.setTimeout(() => setReady(true), 1200);
    return () => window.clearTimeout(timer);
  }, [isIos]);

  if (!isIos || !ready || dismissed || isStandalonePwa || suppressed) {
    return null;
  }

  const handleDismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {
      // Ignore storage errors
    }
  };

  return (
    <aside
      className={`install-banner glass-surface ${proMode ? 'is-pro-open' : ''}`}
      role="region"
      aria-label="Install Baric on iOS"
    >
      <div className="install-banner-icon" aria-hidden="true">
        <svg viewBox="0 0 32 32" fill="none">
          <g transform="rotate(-24 16 16)">
            <ellipse
              cx="16"
              cy="16"
              rx="12"
              ry="10"
              stroke="currentColor"
              strokeOpacity="0.4"
              strokeWidth="1.4"
            />
            <ellipse
              cx="17.3"
              cy="15.5"
              rx="8.3"
              ry="6.7"
              stroke="currentColor"
              strokeOpacity="0.7"
              strokeWidth="1.5"
            />
            <ellipse
              cx="18.4"
              cy="15.1"
              rx="4.7"
              ry="3.7"
              stroke="currentColor"
              strokeOpacity="0.95"
              strokeWidth="1.6"
            />
            <circle cx="19.2" cy="14.85" r="1.85" fill="currentColor" />
          </g>
        </svg>
      </div>

      <div className="install-banner-copy">
        <span className="install-banner-title">Install Baric</span>
        <span className="install-banner-sub install-banner-ios">
          Tap <Share size={12} aria-hidden="true" /> Share → Add to Home Screen
        </span>
      </div>

      <button
        type="button"
        className="icon-mini-btn install-banner-close"
        onClick={handleDismiss}
        aria-label="Dismiss install hint"
        title="Dismiss"
      >
        <X size={14} aria-hidden="true" />
      </button>
    </aside>
  );
}
