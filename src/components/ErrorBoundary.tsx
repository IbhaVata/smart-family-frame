import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** Compact fallback (used inside the frame so one broken mode never blanks the whole frame). */
  compact?: boolean;
  onReset?: () => void;
}
interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ui] render error', error, info.componentStack);
  }

  reset = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    if (this.props.compact) {
      return (
        <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'rgba(244,236,225,.6)', textAlign: 'center', padding: 40 }}>
          <div>
            <div style={{ fontSize: 28, fontFamily: 'var(--serif)', marginBottom: 12 }}>This view hit a snag</div>
            <div style={{ fontSize: 16, marginBottom: 16 }}>{this.state.error.message}</div>
            <button type="button" className="btn" onClick={this.reset}>Try again</button>
          </div>
        </div>
      );
    }
    return (
      <div className="error-screen">
        <div className="card stack">
          <h2>Something went wrong</h2>
          <p className="muted">{this.state.error.message}</p>
          <div className="row">
            <button type="button" className="btn btn-primary" onClick={this.reset}>Try again</button>
            <button type="button" className="btn" onClick={() => window.location.reload()}>Reload</button>
          </div>
        </div>
      </div>
    );
  }
}
