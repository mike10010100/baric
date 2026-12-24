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
      el.showModal();
    } else if (!alert && el.open) {
      el.close();
    }
  }, [alert]);

  if (!alert) {
    return <dialog ref={dialogRef} className="alert-dialog glass-surface" />;
  }

  const expiresLabel = alert.expires
    ? new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      }).format(new Date(alert.expires))
    : null;

  return (
    <dialog
      ref={dialogRef}
      className="alert-dialog glass-surface"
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
          <AlertTriangle size={18} style={{ color: alert.categoryColor, flexShrink: 0 }} />
          <div>
            <h2 className="alert-dialog-title">{alert.event}</h2>
            <div className="alert-dialog-sender">{alert.senderName}</div>
          </div>
        </div>
        <button
          type="button"
          className="icon-mini-btn"
          onClick={onClose}
          aria-label="Close weather bulletin"
        >
          <X size={16} />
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
              <Clock size={12} /> Until {expiresLabel}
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

        <pre className="alert-description">{alert.description}</pre>
      </div>
    </dialog>
  );
}
