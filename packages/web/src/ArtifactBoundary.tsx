import { Component, type ReactNode } from 'react';
import type { SealedArtifact } from './api.ts';
import { JsonView, parseJson } from './JsonView.tsx';
import { captureWebError } from './sentry.ts';

/** Draws an extension's rendering of an artifact; if it throws, a plain fallback shows instead of taking the session view down. */
export class ArtifactBoundary extends Component<{ artifact: SealedArtifact; children: ReactNode }, { failed: boolean; artifact: SealedArtifact }> {
  override state = { failed: false, artifact: this.props.artifact };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  static getDerivedStateFromProps(props: { artifact: SealedArtifact }, state: { failed: boolean; artifact: SealedArtifact }) {
    return props.artifact !== state.artifact ? { failed: false, artifact: props.artifact } : null;
  }
  override componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    captureWebError(error, { artifactKind: this.props.artifact.kind, componentStack: info.componentStack });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    const json = parseJson(this.props.artifact.content ?? '');
    return (
      <div role="alert" className="flex flex-col gap-2 text-[13px]">
        <p className="m-0 text-danger">This couldn't be drawn. Here is what was saved.</p>
        {json ? <JsonView value={json} /> : <pre className="m-0 max-h-80 overflow-auto rounded-xl border border-line bg-canvas p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{this.props.artifact.content}</pre>}
      </div>
    );
  }
}
