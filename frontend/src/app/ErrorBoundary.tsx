import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  /** What the content is of - the page's path: an error is the old page's, so moving to another tries again. */
  of: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
  of: string;
}

/** A page that fails says so, in the frame that still works: without this React takes the whole Console down to an
 * empty page. The commonest reason is an upgrade - the page's script is the old release's, and gone from the server -
 * which a reload puts right (reloadForNewRelease() does it first; this is for when that didn't help). */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, of: this.props.of };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.of === state.of ? null : { error: null, of: props.of };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="empty" role="alert">
        <strong>This page couldn’t be shown</strong>
        <span>
          If the server was upgraded while this tab was open, reloading brings the new version.
          <br />
          <code>{this.state.error.message}</code>
        </span>
        <button type="button" className="btn primary" onClick={() => globalThis.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
