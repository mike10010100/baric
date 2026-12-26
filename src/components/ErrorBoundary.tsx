import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Top-level React ErrorBoundary so no browser quirk, blocked GPU/WebGL context,
 * or unexpected runtime error can ever leave the user staring at a blank screen.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[Baric] Uncaught UI error:', error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    const msg = this.state.error.message || 'An unexpected rendering error occurred.';
    return (
      <main className="error-boundary-shell" role="alert">
        <div className="error-boundary-card glass-surface">
          <h1 className="error-boundary-title">Baric hit a rendering snag</h1>
          <p className="error-boundary-body">
            Something in this browser environment prevented the radar workspace from starting cleanly.
          </p>
          <p className="error-boundary-detail">{msg}</p>
          <div className="error-boundary-actions">
            <button
              type="button"
              className="inspect-dome-btn"
              onClick={() => window.location.reload()}
            >
              Reload Baric
            </button>
          </div>
        </div>
      </main>
    );
  }
}
