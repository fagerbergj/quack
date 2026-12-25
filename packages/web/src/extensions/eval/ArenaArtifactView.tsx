import { ArtifactBoundary } from '../../ArtifactBoundary.tsx';
import { Content } from '../../JsonView.tsx';
import { Markdown } from '../../Markdown.tsx';
import type { SealedArtifact } from '../../api.ts';
import type { Extension } from '../../extension.ts';
import { Badge } from '../../ui/index.ts';
import { contracts } from '../contracts/index.ts';
import { doctorExtension } from '../doctor/index.ts';
import { github } from '../github.ts';
import { newsExtension } from '../news/index.ts';
import { remarkable } from '../remarkable/index.ts';
import { sleeper } from '../sleeper/index.ts';
import type { BlindArtifact } from './api.ts';
import { toSealedArtifact, type ArenaSlice, type GutCheckSummary } from './arena-slices.ts';

// Read-only cards safe for untrusted Arena outputs; omits google/mockups (sandboxed via iframe) and avoids an Artifacts.tsx cycle.
const READONLY_CARD_EXTENSIONS: readonly Extension[] = [
  github,
  sleeper,
  contracts,
  newsExtension,
  doctorExtension,
  remarkable,
];

function renderExtensionCard(artifact: SealedArtifact) {
  const card = READONLY_CARD_EXTENSIONS.map((ext) => ext.card?.(artifact)).find(Boolean);
  return card ? <ArtifactBoundary artifact={artifact}>{card}</ArtifactBoundary> : undefined;
}

function GutCheckCard({ summary }: { summary?: GutCheckSummary }) {
  if (!summary) return <p className="m-0 text-xs text-muted">(no summary available)</p>;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <strong className="text-sm font-semibold text-ink">{summary.headline}</strong>
        {summary.badges.map((b, idx) => (
          <Badge key={`${b.label}-${idx}`} tone={b.tone ?? 'neutral'}>{b.label}</Badge>
        ))}
      </div>
      {summary.lead && (
        <p className="m-0 text-[13.5px] leading-relaxed text-ink-2">{summary.lead}</p>
      )}
      {summary.bullets.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {summary.bullets.map((b, idx) => (
            <li key={idx} className="rounded-lg border border-line bg-soft/60 px-2.5 py-2 text-xs leading-5 text-ink">
              {b.label && (
                <span className={`mr-1.5 font-mono text-[11px] font-semibold ${b.tone === 'danger' ? 'text-danger' : b.tone === 'warning' ? 'text-warning' : 'text-accent-ink'}`}>
                  {b.label}
                </span>
              )}
              <span>{b.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Renders a single Quack artifact (read-only card -> markdown/JSON tree -> raw text) without raw JSON leaks. */
export function RenderedArtifact({
  content,
  artifactKind,
  sideId,
  raw = false,
  maxHeightClass = 'max-h-[520px]',
}: {
  content: string | null | undefined;
  artifactKind?: string | null;
  sideId: string;
  raw?: boolean;
  maxHeightClass?: string;
}) {
  const text = content ?? '';
  if (!text.trim()) return <p className="m-0 text-xs text-muted">(empty response)</p>;
  if (raw) {
    return (
      <pre className={`m-0 ${maxHeightClass} overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-soft/40 p-3 font-mono text-[11.5px] leading-5 text-ink`}>
        {text}
      </pre>
    );
  }
  const sealed = toSealedArtifact(text, artifactKind, sideId);
  const card = renderExtensionCard(sealed);
  return (
    <div className={`${maxHeightClass} overflow-auto`}>
      {card ?? <Content text={text} />}
    </div>
  );
}

function previewUrlWithTheme(previewUrl: string | null, theme: 'light' | 'dark'): string {
  if (!previewUrl) return '';
  return `${previewUrl}${previewUrl.includes('?') ? '&' : '?'}raw=1&theme=${theme}`;
}

function SandboxedUiPane({ label, previewSrc, view, viewport, sourceText }: {
  label: string; previewSrc: string; view: 'preview' | 'source'; viewport: 'desktop' | 'mobile'; sourceText?: string;
}) {
  return (
    <div className="bg-soft p-3">
      {view === 'preview' && previewSrc ? (
        <iframe
          sandbox="allow-scripts"
          src={previewSrc}
          title={`Generated UI preview — Model ${label}`}
          className={`block rounded-lg border border-line-strong bg-white ${viewport === 'mobile' ? 'mx-auto h-[520px] w-full max-w-[390px]' : 'h-[420px] w-full'}`}
        />
      ) : (
        <pre className="m-0 max-h-[420px] overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface p-3 font-mono text-[11.5px] text-ink">
          {sourceText ?? 'Loading source…'}
        </pre>
      )}
    </div>
  );
}

/** Renders one side of a Blind Arena pair: native read-only Quack card, gut-check slice, sandboxed UI iframe, or raw source. */
export function ArenaArtifactView({
  side,
  label,
  artifact,
  slice,
  view,
  viewport,
  theme,
  sourceText,
}: {
  side: 'a' | 'b';
  label: string;
  artifact: BlindArtifact;
  slice?: ArenaSlice;
  view: 'preview' | 'source';
  viewport: 'desktop' | 'mobile';
  theme: 'light' | 'dark';
  sourceText?: string;
}) {
  const isSandboxedUi = artifact.renderModality === 'html' || artifact.renderModality === 'a2ui';
  if (isSandboxedUi) {
    return (
      <SandboxedUiPane
        label={label}
        previewSrc={previewUrlWithTheme(artifact.previewUrl, theme)}
        view={view}
        viewport={viewport}
        sourceText={sourceText ?? artifact.content ?? undefined}
      />
    );
  }
  if (view === 'source') {
    return (
      <div className="p-3.5">
        <RenderedArtifact content={sourceText ?? artifact.content} artifactKind={artifact.artifactKind} sideId={side} raw />
      </div>
    );
  }
  if (slice?.mode === 'summary') {
    return (
      <div className="max-h-[520px] overflow-auto p-4">
        <GutCheckCard summary={side === 'a' ? slice.summaryA : slice.summaryB} />
      </div>
    );
  }
  if (slice?.mode === 'markdown') {
    const md = side === 'a' ? slice.contentA : slice.contentB;
    return (
      <div className="max-h-[520px] overflow-auto p-4 text-[13.5px] leading-relaxed text-ink">
        {md ? <Markdown text={md} /> : <p className="m-0 text-xs text-muted">(empty slice)</p>}
      </div>
    );
  }
  return (
    <div className="p-3.5">
      <RenderedArtifact content={artifact.content} artifactKind={artifact.artifactKind} sideId={side} />
    </div>
  );
}
