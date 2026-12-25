import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, EmptyState, FilterButton, Select, ToggleChip } from '../../ui/index.ts';
import {
  arenaNext,
  arenaSkip,
  arenaVote,
  fetchArenaPairSources,
  type BlindPair,
  type BlindSide,
  type EvalSuite,
  type Modality,
  type PostVoteReveal,
  type RevealedSide,
} from './api.ts';
import { ArenaArtifactView } from './ArenaArtifactView.tsx';
import { buildArenaSlicePlan, type ArenaSlice } from './arena-slices.ts';
import { fmtDuration, fmtPct } from './format.ts';

const PREF_STEPS: ReadonlyArray<{ score: number; label: string; short: string; key: string }> = [
  { score: -1, label: 'Strong A', short: '−1', key: '1' },
  { score: -0.5, label: 'Lean A', short: '−0.5', key: '2' },
  { score: 0, label: 'Tie', short: '0', key: '3' },
  { score: 0.5, label: 'Lean B', short: '+0.5', key: '4' },
  { score: 1, label: 'Strong B', short: '+1', key: '5' },
];

const UI_TAGS = ['Cleaner hierarchy', 'Too cluttered', 'Better mobile layout', 'Calm style', 'Too many buttons', 'One clear action'];
const TEXT_TAGS = ['Clearer', 'More helpful', 'Better structure', 'Too verbose', 'Code works', 'Tone fits', 'Too hedgy'];
const QUICKFIRE_STORAGE_KEY = 'quack:arena:quickfire';

function readQuickFire(): boolean {
  try {
    return window.localStorage.getItem(QUICKFIRE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function UiControlBar({ viewport, theme, view, onViewport, onTheme, onView }: {
  viewport: 'desktop' | 'mobile'; theme: 'light' | 'dark'; view: 'preview' | 'source';
  onViewport: (v: 'desktop' | 'mobile') => void; onTheme: (v: 'light' | 'dark') => void; onView: (v: 'preview' | 'source') => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-xs">
      <span className="font-semibold text-muted">Generated UI preview</span>
      <div role="group" aria-label="Viewport, synced for both previews" className="inline-flex rounded-lg border border-line bg-soft p-0.5">
        <button type="button" onClick={() => onViewport('desktop')} className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${viewport === 'desktop' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Desktop</button>
        <button type="button" onClick={() => onViewport('mobile')} className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${viewport === 'mobile' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Mobile</button>
      </div>
      <div role="group" aria-label="Theme, synced for both previews" className="inline-flex rounded-lg border border-line bg-soft p-0.5">
        <button type="button" onClick={() => onTheme('light')} className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${theme === 'light' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Light</button>
        <button type="button" onClick={() => onTheme('dark')} className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${theme === 'dark' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Dark</button>
      </div>
      <div role="group" aria-label="Preview or source" className="inline-flex rounded-lg border border-line bg-soft p-0.5">
        <button type="button" onClick={() => onView('preview')} className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${view === 'preview' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Preview</button>
        <button type="button" onClick={() => onView('source')} className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${view === 'source' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Source</button>
      </div>
      <span className="ml-auto text-muted">One change updates both models.</span>
    </div>
  );
}

function SliceControlBar({ slices, activeSliceId, view, onSlice, onStep, onView }: {
  slices: ArenaSlice[]; activeSliceId: string; view: 'preview' | 'source';
  onSlice: (id: string) => void; onStep: (delta: -1 | 1) => void; onView: (v: 'preview' | 'source') => void;
}) {
  const idx = Math.max(0, slices.findIndex((s) => s.id === activeSliceId));
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-xs">
      {slices.length > 1 ? (
        <div role="group" aria-label="Synced artifact slice" className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            aria-label="Previous slice"
            disabled={idx === 0}
            onClick={() => onStep(-1)}
            className="cursor-pointer rounded-md border border-line bg-soft px-2 py-1 text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            ‹
          </button>
          <div className="inline-flex flex-wrap rounded-lg border border-line bg-soft p-0.5">
            {slices.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={s.id === activeSliceId && view === 'preview'}
                onClick={() => { onView('preview'); onSlice(s.id); }}
                className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${s.id === activeSliceId && view === 'preview' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}
              >
                {s.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            aria-label="Next slice"
            disabled={idx >= slices.length - 1}
            onClick={() => onStep(1)}
            className="cursor-pointer rounded-md border border-line bg-soft px-2 py-1 text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            ›
          </button>
        </div>
      ) : (
        <span className="font-semibold text-muted">Artifact card</span>
      )}
      <div role="group" aria-label="Card or raw source" className="ml-auto inline-flex rounded-lg border border-line bg-soft p-0.5">
        <button type="button" onClick={() => onView('preview')} className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${view === 'preview' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Card</button>
        <button type="button" onClick={() => onView('source')} className={`cursor-pointer rounded-md border-0 px-2 py-1 font-medium ${view === 'source' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Raw</button>
      </div>
    </div>
  );
}

function PromptHeader({ pair }: { pair: BlindPair }) {
  const [expanded, setExpanded] = useState(false);
  const prompt = pair.prompt ?? '';
  const isLong = prompt.length > 260;
  const shown = isLong && !expanded ? `${prompt.slice(0, 240).trimEnd()}…` : prompt;
  const kindLabel = pair.sideA?.artifact.artifactKind ?? pair.sideB?.artifact.artifactKind;
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge tone="neutral">{pair.datasetId}</Badge>
        {kindLabel && <Badge tone="info">{kindLabel}</Badge>}
        <span className="font-mono text-muted">{pair.caseId}</span>
        <span className="ml-auto text-muted">Identities hidden until you vote</span>
      </div>
      <p className="m-0 mt-2 text-[14.5px] leading-relaxed text-ink">{shown}</p>
      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1.5 cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline"
        >
          {expanded ? 'Collapse prompt' : 'Show full prompt'}
        </button>
      )}
    </Card>
  );
}

function SidePanel({ label, side, revealedModel, slice, viewport, theme, view, sourceText, hiddenOnMobile }: {
  label: 'A' | 'B'; side: BlindSide; revealedModel?: string; slice?: ArenaSlice;
  viewport: 'desktop' | 'mobile'; theme: 'light' | 'dark'; view: 'preview' | 'source';
  sourceText?: string; hiddenOnMobile: boolean;
}) {
  const isUi = side.artifact.renderModality === 'html' || side.artifact.renderModality === 'a2ui';
  return (
    <article className={`overflow-hidden rounded-xl border border-line bg-surface ${hiddenOnMobile ? 'hidden sm:block' : 'block'}`}>
      <div className="flex items-center gap-2 border-b border-line bg-soft px-3.5 py-2 text-xs">
        <strong className="text-sm text-ink">Model {label}{revealedModel ? ` · ${revealedModel}` : ''}</strong>
        <Badge tone={revealedModel ? 'accent' : 'neutral'}>{revealedModel ? 'Revealed' : isUi ? 'Anonymous · Generated UI' : 'Anonymous'}</Badge>
      </div>
      <ArenaArtifactView
        side={label === 'A' ? 'a' : 'b'}
        label={label}
        artifact={side.artifact}
        slice={slice}
        view={view}
        viewport={viewport}
        theme={theme}
        sourceText={sourceText}
      />
    </article>
  );
}

function RevealBox({ label, side, preferred }: { label: 'A' | 'B'; side: RevealedSide; preferred: boolean }) {
  return (
    <div className={`rounded-xl border p-3.5 ${preferred ? 'border-accent bg-soft/70' : 'border-line bg-surface'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-sm text-ink">Model {label} — {side.modelId}</strong>
        {preferred && <Badge tone="accent">Your pick</Badge>}
      </div>
      <dl className="m-0 mt-2.5 grid grid-cols-3 gap-2 border-t border-line pt-2.5 text-xs sm:grid-cols-5 tabular-nums">
        <div><dt className="text-[10.5px] uppercase text-muted">Result</dt><dd className="m-0 font-semibold text-ink">{side.stats.passed ? 'Pass' : 'Fail'}</dd></div>
        <div><dt className="text-[10.5px] uppercase text-muted">Score</dt><dd className="m-0 font-semibold text-ink">{side.stats.rubricScore != null ? side.stats.rubricScore.toFixed(2) : '—'}</dd></div>
        <div><dt className="text-[10.5px] uppercase text-muted">Latency</dt><dd className="m-0 font-semibold text-ink">{side.stats.latencyMs != null ? fmtDuration(side.stats.latencyMs) : '—'}</dd></div>
        <div><dt className="text-[10.5px] uppercase text-muted">Speed</dt><dd className="m-0 font-semibold text-ink">{side.stats.tokensPerActiveSec != null ? `${side.stats.tokensPerActiveSec} tok/s` : '—'}</dd></div>
        <div><dt className="text-[10.5px] uppercase text-muted">Cache</dt><dd className="m-0 font-semibold text-ink">{fmtPct(side.stats.cacheHitRate)}</dd></div>
      </dl>
    </div>
  );
}

const isUiArtifact = (side?: BlindSide) =>
  side?.artifact.renderModality === 'html' || side?.artifact.renderModality === 'a2ui';

const scoreHint = (score: number | null, quickFire: boolean) => {
  if (quickFire) return '1-tap submits immediately · keys 1–5';
  if (score === null) return 'Tap a pick or press 1–5';
  if (score === 0) return 'Tie — equally good';
  return score < 0 ? `Prefer A (${score})` : `Prefer B (+${score})`;
};

function ArenaVoteCard({ score, why, tags, quickTags, quickFire, submitting, onScore, onWhy, onToggleTag, onToggleQuickFire, onSkip, onSubmit }: {
  score: number | null; why: string; tags: string[]; quickTags: string[]; quickFire: boolean; submitting: boolean;
  onScore: (v: number) => void; onWhy: (v: string) => void; onToggleTag: (t: string) => void;
  onToggleQuickFire: () => void; onSkip: () => void; onSubmit: () => void;
}) {
  const [notesOpen, setNotesOpen] = useState(false);
  const noteCount = tags.length + (why.trim() ? 1 : 0);
  return (
    <Card className="sticky bottom-2 z-10 shadow-card">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-[14.5px] font-semibold text-ink">Gut check — which do you prefer?</h3>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <ToggleChip active={quickFire} onToggle={onToggleQuickFire}>1-tap quick-fire</ToggleChip>
          <button
            type="button"
            onClick={() => setNotesOpen((v) => !v)}
            className="cursor-pointer rounded-lg border border-line bg-soft px-2.5 py-1 text-xs font-medium text-ink-2 hover:text-ink"
          >
            {notesOpen ? 'Hide note' : noteCount ? `Note & tags (${noteCount})` : 'Add note / tags'}
          </button>
        </div>
      </div>

      <div role="radiogroup" aria-label="Preference from -1 to +1" className="mt-2.5 grid grid-cols-5 gap-1.5 sm:gap-2">
        {PREF_STEPS.map((step) => {
          const selected = score === step.score;
          return (
            <button
              key={step.score}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={submitting}
              onClick={() => onScore(step.score)}
              className={`focus-ring cursor-pointer rounded-xl border px-1.5 py-2 text-center transition disabled:opacity-50 ${selected ? 'border-accent bg-soft font-semibold text-ink ring-1 ring-accent' : 'border-line bg-surface text-ink-2 hover:border-line-strong'}`}
            >
              <div className="flex items-center justify-center gap-1 font-mono text-xs font-bold sm:text-sm">
                <span>{step.short}</span>
                <span className="hidden rounded bg-soft px-1 text-[10px] font-normal text-muted sm:inline">{step.key}</span>
              </div>
              <div className="mt-0.5 text-[10.5px] text-muted sm:text-xs">{step.label}</div>
            </button>
          );
        })}
      </div>

      {notesOpen && (
        <div className="mt-3 border-t border-line pt-3">
          <label className="block text-xs font-semibold text-ink">
            Why? <span className="font-normal text-muted">Optional — teaches your Taste Profile.</span>
            <input
              value={why}
              onChange={(e) => onWhy(e.target.value)}
              maxLength={500}
              placeholder="e.g. B gets straight to the point with a cleaner structure"
              className="mt-1.5 block w-full rounded-xl border border-line bg-surface px-3 py-2 text-xs text-ink"
            />
          </label>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {quickTags.map((t) => (
              <ToggleChip key={t} active={tags.includes(t)} onToggle={() => onToggleTag(t)}>{t}</ToggleChip>
            ))}
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button onClick={onSkip}>Skip</Button>
        <span className="ml-auto text-xs text-muted">{scoreHint(score, quickFire)}</span>
        {!quickFire && (
          <Button variant="primary" disabled={score === null || submitting} onClick={onSubmit}>
            {submitting ? 'Submitting…' : 'Submit vote & reveal'}
          </Button>
        )}
      </div>
    </Card>
  );
}

function ArenaRevealCard({ reveal, onNext }: { reveal: PostVoteReveal; onNext: () => void }) {
  return (
    <Card className="sticky bottom-2 z-10 shadow-card">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-[15px] font-semibold text-ink">Vote recorded — here&apos;s who they were</h3>
        <Badge tone="accent">Score {reveal.score > 0 ? `+${reveal.score}` : reveal.score} ({reveal.derivedWinner.toUpperCase()})</Badge>
      </div>
      <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
        <RevealBox label="A" side={reveal.sideA} preferred={reveal.derivedWinner === 'a'} />
        <RevealBox label="B" side={reveal.sideB} preferred={reveal.derivedWinner === 'b'} />
      </div>
      <div className="mt-3 flex items-center justify-between gap-2">
        <span className="text-xs text-muted">{reveal.progress.remainingPairs > 0 ? `${reveal.progress.remainingPairs} more pairs ready · press Enter` : 'That was the last pair.'}</span>
        <Button variant="primary" onClick={onNext}>Next pair →</Button>
      </div>
    </Card>
  );
}

function ArenaPairBody({ pair, reveal, score, why, tags, quickFire, submitting, mobileSide, uiViewport, uiTheme, uiView, sources, activeSliceId, slices, onSlice, onStepSlice, onMobileSide, onUiViewport, onUiTheme, onUiView, onScore, onWhy, onToggleTag, onToggleQuickFire, onSkip, onSubmit, onNext }: {
  pair: BlindPair; reveal: PostVoteReveal | null; score: number | null; why: string; tags: string[]; quickFire: boolean; submitting: boolean;
  mobileSide: 'A' | 'B'; uiViewport: 'desktop' | 'mobile'; uiTheme: 'light' | 'dark'; uiView: 'preview' | 'source';
  sources: { a?: string; b?: string }; activeSliceId: string; slices: ArenaSlice[];
  onSlice: (id: string) => void; onStepSlice: (delta: -1 | 1) => void;
  onMobileSide: (s: 'A' | 'B') => void; onUiViewport: (v: 'desktop' | 'mobile') => void;
  onUiTheme: (t: 'light' | 'dark') => void; onUiView: (v: 'preview' | 'source') => void;
  onScore: (v: number) => void; onWhy: (v: string) => void; onToggleTag: (t: string) => void;
  onToggleQuickFire: () => void; onSkip: () => void; onSubmit: () => void; onNext: () => void;
}) {
  if (!pair.sideA || !pair.sideB || !pair.pairToken) return null;
  const isUiPair = isUiArtifact(pair.sideA) || isUiArtifact(pair.sideB);
  const activeSlice = slices.find((s) => s.id === activeSliceId) ?? slices[0];
  return (
    <>
      <PromptHeader key={pair.pairToken} pair={pair} />

      <div role="tablist" aria-label="Choose model output on mobile" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-soft p-1 sm:hidden">
        <button type="button" role="tab" aria-selected={mobileSide === 'A'} onClick={() => onMobileSide('A')} className={`cursor-pointer rounded-lg border-0 py-2 text-xs font-semibold ${mobileSide === 'A' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Model A</button>
        <button type="button" role="tab" aria-selected={mobileSide === 'B'} onClick={() => onMobileSide('B')} className={`cursor-pointer rounded-lg border-0 py-2 text-xs font-semibold ${mobileSide === 'B' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Model B</button>
      </div>

      {isUiPair ? (
        <UiControlBar viewport={uiViewport} theme={uiTheme} view={uiView} onViewport={onUiViewport} onTheme={onUiTheme} onView={onUiView} />
      ) : (
        <SliceControlBar slices={slices} activeSliceId={activeSlice?.id ?? 'full'} view={uiView} onSlice={onSlice} onStep={onStepSlice} onView={onUiView} />
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <SidePanel label="A" side={pair.sideA} revealedModel={reveal?.sideA.modelId} slice={activeSlice} viewport={uiViewport} theme={uiTheme} view={uiView} sourceText={sources.a} hiddenOnMobile={mobileSide !== 'A'} />
        <SidePanel label="B" side={pair.sideB} revealedModel={reveal?.sideB.modelId} slice={activeSlice} viewport={uiViewport} theme={uiTheme} view={uiView} sourceText={sources.b} hiddenOnMobile={mobileSide !== 'B'} />
      </div>

      {reveal ? (
        <ArenaRevealCard reveal={reveal} onNext={onNext} />
      ) : (
        <ArenaVoteCard
          score={score} why={why} tags={tags} quickTags={isUiPair ? UI_TAGS : TEXT_TAGS} quickFire={quickFire} submitting={submitting}
          onScore={onScore} onWhy={onWhy} onToggleTag={onToggleTag} onToggleQuickFire={onToggleQuickFire} onSkip={onSkip} onSubmit={onSubmit}
        />
      )}
    </>
  );
}

const isEditableTarget = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);

export function ArenaTab({ suites, onVoted, onOpenTaste, onError }: {
  suites: EvalSuite[];
  onVoted?: () => void;
  onOpenTaste: () => void;
  onError: (msg: string) => void;
}) {
  const [sessionKey] = useState(() => `arena_${Math.random().toString(36).slice(2, 10)}`);
  const [suiteId, setSuiteId] = useState('');
  const [modality, setModality] = useState<Modality | ''>('');
  const [includeRetired, setIncludeRetired] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [quickFire, setQuickFire] = useState(readQuickFire);
  const [pair, setPair] = useState<BlindPair | null>(null);
  const [loading, setLoading] = useState(true);
  const [score, setScore] = useState<number | null>(null);
  const [why, setWhy] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [reveal, setReveal] = useState<PostVoteReveal | null>(null);
  const [mobileSide, setMobileSide] = useState<'A' | 'B'>('A');
  const [uiViewport, setUiViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [uiTheme, setUiTheme] = useState<'light' | 'dark'>('light');
  const [uiView, setUiView] = useState<'preview' | 'source'>('preview');
  const [sources, setSources] = useState<{ a?: string; b?: string }>({});
  const [activeSliceId, setActiveSliceId] = useState('gut-check');
  const [reloadTick, setReloadTick] = useState(0);

  const slicePlan = useMemo(
    () => (pair?.sideA && pair.sideB ? buildArenaSlicePlan(pair.sideA.artifact, pair.sideB.artifact) : { slices: [], defaultSliceId: 'full' }),
    [pair],
  );

  const fetchNextPair = useCallback(() => arenaNext({
    sessionKey,
    ...(suiteId && { suiteId }),
    ...(modality && { modality }),
    ...(includeRetired && { includeRetired: true }),
  }), [sessionKey, suiteId, modality, includeRetired]);

  useEffect(() => {
    let alive = true;
    fetchNextPair()
      .then((next) => {
        if (!alive) return;
        setPair(next);
        setReveal(null);
        setScore(null);
        setWhy('');
        setTags([]);
        setSources({});
        setUiView('preview');
        setActiveSliceId(next.sideA && next.sideB ? buildArenaSlicePlan(next.sideA.artifact, next.sideB.artifact).defaultSliceId : 'full');
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        onError((err as Error).message);
        setLoading(false);
      });
    return () => { alive = false; };
  }, [fetchNextPair, reloadTick, onError]);

  const loadNext = useCallback(() => { setLoading(true); setReloadTick((n) => n + 1); }, []);

  const toggleQuickFire = () => {
    setQuickFire((cur) => {
      const next = !cur;
      try { window.localStorage.setItem(QUICKFIRE_STORAGE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  };

  const onSwitchUiView = async (nextView: 'preview' | 'source') => {
    setUiView(nextView);
    if (nextView !== 'source' || !pair?.pairToken || (sources.a && sources.b)) return;
    if (pair.sideA?.artifact.content !== null && pair.sideB?.artifact.content !== null) return;
    try {
      setSources(await fetchArenaPairSources(pair.pairToken));
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const toggleTag = (t: string) => setTags((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : cur.length < 5 ? [...cur, t] : cur));

  const submitScore = useCallback(async (chosenScore: number) => {
    if (!pair?.pairToken || submitting) return;
    setSubmitting(true);
    try {
      setReveal(await arenaVote(pair.pairToken, {
        score: chosenScore,
        why: why.trim() || null,
        tags,
        sessionKey,
        ...(includeRetired && { includeRetired: true }),
      }));
      onVoted?.();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }, [pair, submitting, why, tags, sessionKey, includeRetired, onVoted, onError]);

  const onSelectScore = useCallback((v: number) => {
    setScore(v);
    if (quickFire) void submitScore(v);
  }, [quickFire, submitScore]);

  const onSubmitVote = useCallback(() => {
    if (score !== null) void submitScore(score);
  }, [score, submitScore]);

  const onSkip = useCallback(async () => {
    if (!pair?.pairToken) return;
    try {
      await arenaSkip(pair.pairToken, sessionKey, includeRetired);
      loadNext();
    } catch (err) {
      onError((err as Error).message);
    }
  }, [pair, sessionKey, includeRetired, loadNext, onError]);

  const stepSlice = useCallback((delta: -1 | 1) => {
    if (slicePlan.slices.length <= 1) return;
    setUiView('preview');
    setActiveSliceId((cur) => {
      const i = Math.max(0, slicePlan.slices.findIndex((s) => s.id === cur));
      return slicePlan.slices[Math.min(slicePlan.slices.length - 1, Math.max(0, i + delta))]!.id;
    });
  }, [slicePlan.slices]);

  useEffect(() => {
    if (loading || !pair || pair.exhausted) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
      if (reveal) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); loadNext(); }
        return;
      }
      const step = PREF_STEPS.find((p) => p.key === e.key);
      if (step) { e.preventDefault(); onSelectScore(step.score); return; }
      if (e.key === 'Enter' && score !== null) { e.preventDefault(); onSubmitVote(); return; }
      if (e.key === 's' || e.key === 'S') { e.preventDefault(); void onSkip(); return; }
      if (e.key === '[') { e.preventDefault(); stepSlice(-1); return; }
      if (e.key === ']') { e.preventDefault(); stepSlice(1); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [loading, pair, reveal, score, loadNext, onSelectScore, onSubmitVote, onSkip, stepSlice]);

  const activeFilterCount = Number(Boolean(suiteId)) + Number(Boolean(modality)) + Number(includeRetired);
  const progress = reveal?.progress ?? pair?.progress;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h2 className="m-0 text-[18px] font-semibold text-ink">Blind Arena</h2>
          <p className="m-0 mt-0.5 text-xs text-muted">Same prompt, two anonymous models. Gut-check the cards, vote first — identities reveal after.</p>
        </div>
        <div className="ml-auto flex items-center gap-2.5">
          {progress && (
            <span className="text-xs text-muted tabular-nums">
              <strong className="text-ink">{progress.remainingPairs}</strong> remaining · {progress.votedPairs} voted
              {progress.skippedThisSession ? ` · ${progress.skippedThisSession} skipped` : ''}
            </span>
          )}
          <FilterButton open={filtersOpen} activeCount={activeFilterCount} onToggle={() => setFiltersOpen((v) => !v)} label="Filter arena pairs" />
        </div>
      </div>

      {filtersOpen && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface p-3 shadow-card">
          <Select label="Suite" value={suiteId} onChange={(e) => setSuiteId(e.target.value)}>
            <option value="">All suites</option>
            {suites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
          <Select label="Modality" value={modality} onChange={(e) => setModality(e.target.value as Modality | '')}>
            <option value="">All modalities</option>
            <option value="ui">UI &amp; Mockups</option>
            <option value="prose">Prose</option>
            <option value="code">Code</option>
            <option value="analysis">Analysis</option>
          </Select>
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-ink-2">
            <input type="checkbox" checked={includeRetired} onChange={(e) => setIncludeRetired(e.target.checked)} />
            Include retired models
          </label>
        </div>
      )}

      {loading && <p className="m-0 text-sm text-muted">Loading next blind pair…</p>}

      {!loading && (!pair || pair.exhausted) && (
        <Card className="py-8 text-center">
          <EmptyState title="All caught up" detail="Every eligible cross-model pair in this filter has been voted on." />
          <div className="mt-4 flex justify-center gap-2">
            <Button variant="primary" onClick={onOpenTaste}>Review Taste Profile</Button>
            <Button onClick={loadNext}>Check again</Button>
          </div>
        </Card>
      )}

      {!loading && pair && !pair.exhausted && (
        <ArenaPairBody
          pair={pair} reveal={reveal} score={score} why={why} tags={tags} quickFire={quickFire} submitting={submitting}
          mobileSide={mobileSide} uiViewport={uiViewport} uiTheme={uiTheme} uiView={uiView} sources={sources}
          activeSliceId={activeSliceId} slices={slicePlan.slices} onSlice={setActiveSliceId} onStepSlice={stepSlice}
          onMobileSide={setMobileSide} onUiViewport={setUiViewport} onUiTheme={setUiTheme}
          onUiView={(v) => void onSwitchUiView(v)} onScore={onSelectScore} onWhy={setWhy} onToggleTag={toggleTag}
          onToggleQuickFire={toggleQuickFire} onSkip={() => void onSkip()} onSubmit={onSubmitVote} onNext={loadNext}
        />
      )}
    </div>
  );
}
