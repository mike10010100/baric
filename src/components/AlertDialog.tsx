import { useEffect, useRef } from 'react';
import { AlertTriangle, Clock, X } from 'lucide-react';
import type { WeatherAlertFeature } from '../types/radar';

interface AlertDialogProps {
  alert: WeatherAlertFeature | null;
  onClose: () => void;
}

export function AlertDialog({ alert, onClose }: AlertDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (alert && !el.open) {
      try {
        el.showModal();
      } catch {
        // Ignore if dialog cannot open modally in restricted environments
      }
    } else if (!alert && el.open) {
      el.close();
    }
  }, [alert]);

  if (!alert) {
    return <dialog ref={dialogRef} className="alert-dialog glass-surface" />;
  }

  const expiresMs = alert.expires ? Date.parse(alert.expires) : NaN;
  const expiresLabel = Number.isFinite(expiresMs)
    ? new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      }).format(new Date(expiresMs))
    : null;
  const expiresRelative = (() => {
    if (!Number.isFinite(expiresMs)) return null;
    const diffMin = Math.round((expiresMs - Date.now()) / 60_000);
    if (diffMin <= 0) return 'Expiring';
    if (diffMin < 60) return `Ends in ${diffMin}m`;
    const hrs = Math.floor(diffMin / 60);
    const rem = diffMin % 60;
    return rem > 0 ? `Ends in ${hrs}h ${rem}m` : `Ends in ${hrs}h`;
  })();
  // Unwrap hard 70-col NWS line breaks inside paragraphs while preserving blank-line paragraphs and bullet items
  const formattedDescription = alert.description
    .replace(/\r\n/g, '\n')
    .replace(/(?<!\n)\n(?!\n|\*|-|•|\.\.\.|\s{2,}|WHAT|WHERE|WHEN|IMPACTS|ADDITIONAL)/g, ' ');

  return (
    <dialog
      ref={dialogRef}
      className="alert-dialog glass-surface"
      aria-labelledby="baric-alert-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="alert-dialog-head" style={{ borderColor: alert.categoryColor }}>
        <div className="alert-title-wrap">
          <AlertTriangle
            size={18}
            style={{ color: alert.categoryColor, flexShrink: 0 }}
            aria-hidden="true"
          />
          <div>
            <h2 id="baric-alert-dialog-title" className="alert-dialog-title">
              {alert.event}
            </h2>
            <div className="alert-dialog-sender">{alert.senderName}</div>
          </div>
        </div>
        <button
          type="button"
          className="icon-mini-btn"
          onClick={onClose}
          aria-label="Close weather bulletin"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="alert-dialog-body">
        <div className="alert-meta-chips">
          <span
            className="severity-chip"
            style={{
              background: `${alert.categoryColor}24`,
              color: alert.categoryColor,
              borderColor: `${alert.categoryColor}66`,
            }}
          >
            {alert.severity} · {alert.urgency}
          </span>
          {expiresLabel && (
            <span className="expires-chip">
              <Clock size={12} aria-hidden="true" /> Until {expiresLabel}
              {expiresRelative ? ` (${expiresRelative})` : ''}
            </span>
          )}
        </div>

        <p className="alert-headline">{alert.headline}</p>
        {alert.areaDesc && (
          <div className="alert-areas">
            <strong>Affected Areas:</strong> {alert.areaDesc}
          </div>
        )}

        {alert.instruction && (
          <div className="alert-instruction">
            <strong>Safety Instructions</strong>
            <p>{alert.instruction}</p>
          </div>
        )}

        <div className="alert-description">{formattedDescription}</div>
      </div>
    </dialog>
  );
}
