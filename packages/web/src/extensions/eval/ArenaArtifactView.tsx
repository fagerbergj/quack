import { ArtifactBoundary } from '../../ArtifactBoundary.tsx';
import { Content } from '../../JsonView.tsx';
import { Markdown } from '../../Markdown.tsx';
import type { SealedArtifact } from '../../api.ts';
import type { Extension } from '../../extension.ts';
import { Badge } from '../../ui/index.ts';
import { SchemaTree } from '../contracts/SchemaTree.tsx';
import { contracts } from '../contracts/index.ts';
import { doctorExtension } from '../doctor/index.ts';
import { github } from '../github.ts';
import { newsExtension } from '../news/index.ts';
import { remarkable } from '../remarkable/index.ts';
import { sleeper } from '../sleeper/index.ts';
import type { BlindArtifact } from './api.ts';
import { toSealedArtifact, type FocusSection, type FocusSide } from './arena-slices.ts';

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

const NO_CHOICES = () => [];
const NO_TARGET = () => undefined;

function FocusSectionCard({ section }: { section: FocusSection }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-line bg-soft/35 px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">{section.title}</span>
        {section.badge && <Badge tone={section.badge.tone ?? 'neutral'}>{section.badge.label}</Badge>}
        {section.note && <span className="min-w-0 text-xs text-ink-2">{section.note}</span>}
      </div>
      {section.fields && section.fields.length > 0 && (
        <div className="@container -mx-1">
          <SchemaTree rows={section.fields} whyAt={NO_CHOICES} target={NO_TARGET} />
        </div>
      )}
    </div>
  );
}

function FocusedDifferenceCard({ side }: { side?: FocusSide }) {
  if (!side) return <p className="m-0 text-xs text-muted">(no content)</p>;
  return (
    <div className="flex max-h-[520px] flex-col gap-2.5 overflow-auto">
      {(side.heading || (side.badges && side.badges.length > 0)) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {side.heading && (
            <strong className={side.monoHeading ? 'font-mono text-xs font-semibold text-accent-ink' : 'text-[13.5px] font-semibold leading-snug text-ink'}>
              {side.heading}
            </strong>
          )}
          {side.badges?.map((b, idx) => (
            <Badge key={`${b.label}-${idx}`} tone={b.tone ?? 'neutral'}>{b.label}</Badge>
          ))}
        </div>
      )}
      {side.lead && <p className="m-0 text-[13.5px] leading-relaxed text-ink">{side.lead}</p>}
      {side.markdown && (
        <div className="text-[13.5px] leading-relaxed text-ink">
          <Markdown text={side.markdown} />
        </div>
      )}
      {side.sections && side.sections.length > 0 && (
        <div className="flex flex-col gap-2">
          {side.sections.map((section, idx) => <FocusSectionCard key={`${section.title}-${idx}`} section={section} />)}
        </div>
      )}
      {side.bullets && side.bullets.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {side.bullets.map((b, idx) => (
            <li key={idx} className="rounded-lg border border-line bg-soft/60 px-2.5 py-1.5 text-xs leading-5 text-ink">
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
      {card ?? <Content text={sealed.content ?? text} />}
    </div>
  );
}

function previewUrlWithTheme(previewUrl: string | null, theme: 'light' | 'dark'): string {
  if (!previewUrl) return '';
  return `${previewUrl}${previewUrl.includes('?') ? '&' : '?'}raw=1&theme=${theme}`;
}

function SandboxedUiPane({ label, previewSrc, view, viewport, theme, sourceText }: {
  label: string; previewSrc: string; view: 'preview' | 'source'; viewport: 'desktop' | 'mobile'; theme: 'light' | 'dark'; sourceText?: string;
}) {
  return (
    <div className="bg-soft p-3">
      {view === 'preview' && previewSrc ? (
        <iframe
          sandbox="allow-scripts"
          src={previewSrc}
          title={`Generated UI preview — Model ${label}`}
          className={`block rounded-lg border border-line-strong ${theme === 'dark' ? 'bg-surface' : 'bg-canvas'} ${viewport === 'mobile' ? 'mx-auto h-[520px] w-full max-w-[390px]' : 'h-[420px] w-full'}`}
        />
      ) : (
        <pre className="m-0 max-h-[420px] overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface p-3 font-mono text-[11.5px] text-ink">
          {sourceText ?? 'Loading source…'}
        </pre>
      )}
    </div>
  );
}

/** Renders one side of a Blind Arena pair: focused single-difference view, native read-only card, sandboxed UI iframe, or raw source. */
export function ArenaArtifactView({
  side,
  label,
  artifact,
  focusSide,
  displayMode,
  viewport,
  theme,
  sourceText,
}: {
  side: 'a' | 'b';
  label: string;
  artifact: BlindArtifact;
  focusSide?: FocusSide;
  displayMode: 'focus' | 'full' | 'source';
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
        view={displayMode === 'source' ? 'source' : 'preview'}
        viewport={viewport}
        theme={theme}
        sourceText={sourceText ?? artifact.content ?? undefined}
      />
    );
  }
  if (displayMode === 'source') {
    return (
      <div className="p-3">
        <RenderedArtifact content={sourceText ?? artifact.content} artifactKind={artifact.artifactKind} sideId={side} raw />
      </div>
    );
  }
  if (displayMode === 'focus' && focusSide) {
    return (
      <div className="p-3.5">
        <FocusedDifferenceCard side={focusSide} />
      </div>
    );
  }
  return (
    <div className="p-3.5">
      <RenderedArtifact content={artifact.content} artifactKind={artifact.artifactKind} sideId={side} />
    </div>
  );
}
