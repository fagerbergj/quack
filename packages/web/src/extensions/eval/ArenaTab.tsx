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
import { extractArenaFocus, type ArenaFocus } from './arena-slices.ts';
import { fmtDuration, fmtPct } from './format.ts';

const PREF_STEPS: ReadonlyArray<{ score: number; label: string; key: string }> = [
  { score: -1, label: 'Strongly A', key: '1' },
  { score: -0.5, label: 'Lean A', key: '2' },
  { score: 0, label: 'Tie', key: '3' },
  { score: 0.5, label: 'Lean B', key: '4' },
  { score: 1, label: 'Strongly B', key: '5' },
];

const UI_TAGS = ['Cleaner hierarchy', 'Too cluttered', 'Better mobile layout', 'Calm style', 'Too many buttons', 'One clear action'];
const TEXT_TAGS = ['Clearer', 'More helpful', 'Better structure', 'Too verbose', 'Code works', 'Tone fits', 'Too hedgy'];

function preferenceLabel(score: number | null): string {
  if (score === null) return 'Slide A ↔ B';
  return PREF_STEPS.find((s) => s.score === score)?.label ?? 'Tie';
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
    </div>
  );
}

function PromptHeader({ pair, suiteName, focus, displayMode, isUiPair, onDisplayMode }: {
  pair: BlindPair; suiteName: string; focus: ArenaFocus; displayMode: 'focus' | 'full' | 'source'; isUiPair: boolean;
  onDisplayMode: (m: 'focus' | 'full' | 'source') => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const prompt = pair.prompt ?? '';
  const isLong = prompt.length > 160;
  return (
    <div className="rounded-[22px] border border-line bg-surface px-4 py-3 shadow-card">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className="font-semibold text-ink">{suiteName}</span>
        {focus.topic && <Badge tone="neutral">{focus.topic}</Badge>}
        {!isUiPair && (
          <div className="ml-auto flex items-center gap-3">
            {focus.hasFocus && (
              <button
                type="button"
                onClick={() => onDisplayMode(displayMode === 'focus' ? 'full' : 'focus')}
                className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline"
              >
                {displayMode === 'focus' ? 'Full card' : 'Focused view'}
              </button>
            )}
            <button
              type="button"
              onClick={() => onDisplayMode(displayMode === 'source' ? (focus.hasFocus ? 'focus' : 'full') : 'source')}
              className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-muted hover:text-ink hover:underline"
            >
              {displayMode === 'source' ? 'Card' : 'Raw'}
            </button>
          </div>
        )}
      </div>
      {displayMode === 'focus' && focus.compareHint && (
        <p className="m-0 mt-1 text-xs text-muted">{focus.compareHint}</p>
      )}
      {isLong ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="mt-1.5 flex w-full cursor-pointer items-end gap-2 border-0 bg-transparent p-0 text-left text-[13px] leading-snug text-ink-2"
        >
          <span className={`min-w-0 flex-1 ${expanded ? '' : 'line-clamp-2'}`}>{prompt}</span>
          <span className="flex-none text-[11px] font-medium text-link">{expanded ? 'Less' : 'More'}</span>
        </button>
      ) : (
        <p className="m-0 mt-1.5 text-[13px] leading-snug text-ink-2">{prompt}</p>
      )}
    </div>
  );
}

function SidePanel({ label, side, revealedModel, focusSide, displayMode, viewport, theme, sourceText, hiddenOnMobile }: {
  label: 'A' | 'B'; side: BlindSide; revealedModel?: string; focusSide?: ArenaFocus['sideA'];
  displayMode: 'focus' | 'full' | 'source'; viewport: 'desktop' | 'mobile'; theme: 'light' | 'dark';
  sourceText?: string; hiddenOnMobile: boolean;
}) {
  return (
    <article className={`overflow-hidden rounded-[22px] border border-line bg-surface shadow-card ${hiddenOnMobile ? 'hidden sm:block' : 'block'}`}>
      <div className="flex items-center gap-2 border-b border-line bg-soft/60 px-4 py-2 text-xs">
        <strong className="flex-none text-ink">Model {label}</strong>
        {revealedModel && <span className="min-w-0 truncate font-mono text-ink-2">{revealedModel}</span>}
        {revealedModel && <Badge tone="accent" className="ml-auto">Revealed</Badge>}
      </div>
      <ArenaArtifactView
        side={label === 'A' ? 'a' : 'b'}
        label={label}
        artifact={side.artifact}
        focusSide={focusSide}
        displayMode={displayMode}
        viewport={viewport}
        theme={theme}
        sourceText={sourceText}
      />
    </article>
  );
}

function RevealBox({ label, side, preferred }: { label: 'A' | 'B'; side: RevealedSide; preferred: boolean }) {
  const extraStats = [
    side.stats.rubricScore != null ? `Score ${side.stats.rubricScore.toFixed(2)}` : null,
    side.stats.latencyMs != null ? fmtDuration(side.stats.latencyMs) : null,
    side.stats.tokensPerActiveSec != null ? `${side.stats.tokensPerActiveSec} tok/s` : null,
    side.stats.cacheHitRate != null ? `${fmtPct(side.stats.cacheHitRate)} cache` : null,
  ].filter(Boolean).join(', ');
  return (
    <div className={`rounded-lg border px-2.5 py-2 ${preferred ? 'border-accent bg-soft/80' : 'border-line bg-surface'}`}>
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <strong className="text-ink">Model {label} — {side.modelId}</strong>
        {preferred && <Badge tone="accent">Your pick</Badge>}
      </div>
      <div title={extraStats || undefined} className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted tabular-nums">
        <Badge tone={side.stats.passed ? 'success' : 'warning'}>{side.stats.passed ? 'Pass' : 'Fail'}</Badge>
        {side.stats.rubricScore != null && <span>Score {side.stats.rubricScore.toFixed(2)}</span>}
        {side.stats.latencyMs != null && <span className="ml-auto">{fmtDuration(side.stats.latencyMs)}</span>}
      </div>
    </div>
  );
}

const isUiArtifact = (side?: BlindSide) =>
  side?.artifact.renderModality === 'html' || side?.artifact.renderModality === 'a2ui';

function VoteNotesDrawer({ why, tags, quickTags, onWhy, onToggleTag }: {
  why: string; tags: string[]; quickTags: string[];
  onWhy: (v: string) => void; onToggleTag: (t: string) => void;
}) {
  return (
    <div className="mb-2 border-b border-line pb-2">
      <input
        aria-label="Why did you prefer this output?"
        value={why}
        onChange={(e) => onWhy(e.target.value)}
        maxLength={500}
        placeholder="Optional note — teaches your Taste Profile"
        className="block w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink"
      />
      <div className="mt-1.5 flex flex-wrap gap-1">
        {quickTags.map((t) => (
          <ToggleChip key={t} active={tags.includes(t)} onToggle={() => onToggleTag(t)}>{t}</ToggleChip>
        ))}
      </div>
    </div>
  );
}

function VoteSliderRow({ score, label, submitting, onScore }: {
  score: number | null; label: string; submitting: boolean; onScore: (v: number) => void;
}) {
  const aActive = score !== null && score < 0;
  const bActive = score !== null && score > 0;
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={() => onScore(-1)}
        className={`cursor-pointer rounded-md border-0 bg-transparent px-1 py-0.5 text-xs font-semibold ${aActive ? 'text-accent-ink' : 'text-muted hover:text-ink'}`}
      >
        A
      </button>
      <input
        type="range"
        min={-1}
        max={1}
        step={0.5}
        value={score ?? 0}
        disabled={submitting}
        aria-label="Preference between Model A and Model B"
        aria-valuetext={label}
        onChange={(e) => onScore(Number(e.target.value))}
        className="h-5 min-w-0 flex-1 cursor-pointer accent-accent"
      />
      <button
        type="button"
        onClick={() => onScore(1)}
        className={`cursor-pointer rounded-md border-0 bg-transparent px-1 py-0.5 text-xs font-semibold ${bActive ? 'text-accent-ink' : 'text-muted hover:text-ink'}`}
      >
        B
      </button>
      <span className={`w-20 text-right text-xs font-medium ${score === null ? 'text-muted' : 'text-ink'}`}>{label}</span>
    </div>
  );
}

function ArenaVoteBar({ score, why, tags, quickTags, submitting, onScore, onWhy, onToggleTag, onSkip, onSubmit }: {
  score: number | null; why: string; tags: string[]; quickTags: string[]; submitting: boolean;
  onScore: (v: number) => void; onWhy: (v: string) => void; onToggleTag: (t: string) => void;
  onSkip: () => void; onSubmit: () => void;
}) {
  const [notesOpen, setNotesOpen] = useState(false);
  const noteCount = tags.length + (why.trim() ? 1 : 0);
  const label = preferenceLabel(score);
  const noteLabel = notesOpen ? 'Hide note' : noteCount ? `Note (${noteCount})` : 'Note';
  return (
    <div className="sticky bottom-2 z-10 rounded-2xl border border-line bg-surface/95 px-3.5 py-2.5 shadow-card backdrop-blur">
      {notesOpen && (
        <VoteNotesDrawer why={why} tags={tags} quickTags={quickTags} onWhy={onWhy} onToggleTag={onToggleTag} />
      )}
      <VoteSliderRow score={score} label={label} submitting={submitting} onScore={onScore} />
      <div className="mt-1.5 flex items-center gap-3">
        <button type="button" onClick={onSkip} className="cursor-pointer border-0 bg-transparent px-1 py-1 text-xs font-medium text-muted hover:text-ink">
          Skip
        </button>
        <button
          type="button"
          onClick={() => onScore(0)}
          className={`cursor-pointer border-0 bg-transparent px-1 py-1 text-xs font-medium ${score === 0 ? 'font-semibold text-accent-ink' : 'text-muted hover:text-ink'}`}
        >
          Tie
        </button>
        <button
          type="button"
          onClick={() => setNotesOpen((v) => !v)}
          className={`cursor-pointer border-0 bg-transparent px-1 py-1 text-xs font-medium ${notesOpen || noteCount ? 'text-ink' : 'text-muted hover:text-ink'}`}
        >
          {noteLabel}
        </button>
        <Button variant="primary" size="sm" className="ml-auto" disabled={score === null || submitting} onClick={onSubmit}>
          {submitting ? 'Saving…' : 'Submit vote'}
        </Button>
      </div>
    </div>
  );
}

function ArenaRevealBar({ reveal, onNext }: { reveal: PostVoteReveal; onNext: () => void }) {
  return (
    <div className="sticky bottom-2 z-10 rounded-2xl border border-line bg-surface/95 p-3 shadow-card backdrop-blur">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-xs font-semibold text-ink">Vote recorded</strong>
        <Badge tone="neutral">{preferenceLabel(reveal.score)}</Badge>
        <span className="ml-auto text-[11px] text-muted">
          {reveal.progress.remainingPairs > 0 ? `${reveal.progress.remainingPairs} remaining` : 'Last pair'}
        </span>
        <Button variant="primary" className="!py-1 text-xs" onClick={onNext}>Next pair →</Button>
      </div>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <RevealBox label="A" side={reveal.sideA} preferred={reveal.derivedWinner === 'a'} />
        <RevealBox label="B" side={reveal.sideB} preferred={reveal.derivedWinner === 'b'} />
      </div>
    </div>
  );
}

function MobileSideTabs({ mobileSide, onMobileSide }: { mobileSide: 'A' | 'B'; onMobileSide: (s: 'A' | 'B') => void }) {
  return (
    <div role="tablist" aria-label="Choose model output on mobile" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-soft p-1 sm:hidden">
      <button type="button" role="tab" aria-selected={mobileSide === 'A'} onClick={() => onMobileSide('A')} className={`cursor-pointer rounded-lg border-0 py-1.5 text-xs font-semibold ${mobileSide === 'A' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Model A</button>
      <button type="button" role="tab" aria-selected={mobileSide === 'B'} onClick={() => onMobileSide('B')} className={`cursor-pointer rounded-lg border-0 py-1.5 text-xs font-semibold ${mobileSide === 'B' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Model B</button>
    </div>
  );
}

function ArenaPairBody({ pair, suiteName, reveal, score, why, tags, submitting, mobileSide, uiViewport, uiTheme, displayMode, sources, focus, onDisplayMode, onMobileSide, onUiViewport, onUiTheme, onScore, onWhy, onToggleTag, onSkip, onSubmit, onNext }: {
  pair: BlindPair; suiteName: string; reveal: PostVoteReveal | null; score: number | null; why: string; tags: string[]; submitting: boolean;
  mobileSide: 'A' | 'B'; uiViewport: 'desktop' | 'mobile'; uiTheme: 'light' | 'dark'; displayMode: 'focus' | 'full' | 'source';
  sources: { a?: string; b?: string }; focus: ArenaFocus;
  onDisplayMode: (m: 'focus' | 'full' | 'source') => void;
  onMobileSide: (s: 'A' | 'B') => void; onUiViewport: (v: 'desktop' | 'mobile') => void; onUiTheme: (t: 'light' | 'dark') => void;
  onScore: (v: number) => void; onWhy: (v: string) => void; onToggleTag: (t: string) => void;
  onSkip: () => void; onSubmit: () => void; onNext: () => void;
}) {
  if (!pair.sideA || !pair.sideB || !pair.pairToken) return null;
  const isUiPair = isUiArtifact(pair.sideA) || isUiArtifact(pair.sideB);
  const stackBothOnMobile = !isUiPair && displayMode === 'focus' && focus.hasFocus;
  const hideA = !stackBothOnMobile && mobileSide !== 'A';
  const hideB = !stackBothOnMobile && mobileSide !== 'B';
  return (
    <>
      <PromptHeader key={pair.pairToken} pair={pair} suiteName={suiteName} focus={focus} displayMode={displayMode} isUiPair={isUiPair} onDisplayMode={onDisplayMode} />
      {!stackBothOnMobile && <MobileSideTabs mobileSide={mobileSide} onMobileSide={onMobileSide} />}
      {isUiPair && (
        <UiControlBar
          viewport={uiViewport}
          theme={uiTheme}
          view={displayMode === 'source' ? 'source' : 'preview'}
          onViewport={onUiViewport}
          onTheme={onUiTheme}
          onView={(v) => onDisplayMode(v === 'source' ? 'source' : 'full')}
        />
      )}
      <div className="grid gap-2.5 sm:grid-cols-2">
        <SidePanel
          label="A" side={pair.sideA} revealedModel={reveal?.sideA.modelId} focusSide={focus.sideA}
          displayMode={displayMode} viewport={uiViewport} theme={uiTheme} sourceText={sources.a} hiddenOnMobile={hideA}
        />
        <SidePanel
          label="B" side={pair.sideB} revealedModel={reveal?.sideB.modelId} focusSide={focus.sideB}
          displayMode={displayMode} viewport={uiViewport} theme={uiTheme} sourceText={sources.b} hiddenOnMobile={hideB}
        />
      </div>
      {reveal ? (
        <ArenaRevealBar reveal={reveal} onNext={onNext} />
      ) : (
        <ArenaVoteBar
          score={score} why={why} tags={tags} quickTags={isUiPair ? UI_TAGS : TEXT_TAGS} submitting={submitting}
          onScore={onScore} onWhy={onWhy} onToggleTag={onToggleTag} onSkip={onSkip} onSubmit={onSubmit}
        />
      )}
    </>
  );
}

const isEditableTarget = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);

function preferredUiTheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined') {
    const theme = document.documentElement.dataset.theme;
    if (theme === 'dark' || theme === 'light') return theme;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
  return 'light';
}

function resolveSuiteName(suites: EvalSuite[], activeSuiteId: string, datasetId?: string): string {
  if (activeSuiteId) {
    const active = suites.find((s) => s.id === activeSuiteId);
    if (active) return active.name;
  }
  const matches = datasetId ? suites.filter((s) => s.datasetId === datasetId) : [];
  return matches.length === 1 ? matches[0]!.name : (datasetId ?? 'eval');
}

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
  const [pair, setPair] = useState<BlindPair | null>(null);
  const [loading, setLoading] = useState(true);
  const [score, setScore] = useState<number | null>(null);
  const [why, setWhy] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [reveal, setReveal] = useState<PostVoteReveal | null>(null);
  const [mobileSide, setMobileSide] = useState<'A' | 'B'>('A');
  const [uiViewport, setUiViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [uiTheme, setUiTheme] = useState<'light' | 'dark'>(preferredUiTheme);
  const [displayMode, setDisplayMode] = useState<'focus' | 'full' | 'source'>('focus');
  const [sources, setSources] = useState<{ a?: string; b?: string }>({});
  const [reloadTick, setReloadTick] = useState(0);

  const focus = useMemo(
    () => (pair?.sideA && pair.sideB ? extractArenaFocus(pair.sideA.artifact, pair.sideB.artifact) : { hasFocus: false }),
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
        const nextFocus = next.sideA && next.sideB ? extractArenaFocus(next.sideA.artifact, next.sideB.artifact) : { hasFocus: false };
        setDisplayMode(nextFocus.hasFocus ? 'focus' : 'full');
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

  const onChangeDisplayMode = async (nextMode: 'focus' | 'full' | 'source') => {
    setDisplayMode(nextMode);
    if (nextMode !== 'source' || !pair?.pairToken || (sources.a && sources.b)) return;
    if (pair.sideA?.artifact.content !== null && pair.sideB?.artifact.content !== null) return;
    try {
      setSources(await fetchArenaPairSources(pair.pairToken));
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const toggleTag = (t: string) => setTags((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : cur.length < 5 ? [...cur, t] : cur));

  const onSubmitVote = useCallback(async () => {
    if (score === null || !pair?.pairToken || submitting) return;
    setSubmitting(true);
    try {
      setReveal(await arenaVote(pair.pairToken, {
        score,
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
  }, [pair, score, submitting, why, tags, sessionKey, includeRetired, onVoted, onError]);

  const onSkip = useCallback(async () => {
    if (!pair?.pairToken) return;
    try {
      await arenaSkip(pair.pairToken, sessionKey, includeRetired);
      loadNext();
    } catch (err) {
      onError((err as Error).message);
    }
  }, [pair, sessionKey, includeRetired, loadNext, onError]);

  useEffect(() => {
    if (loading || !pair || pair.exhausted) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
      if (reveal) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); loadNext(); }
        return;
      }
      const step = PREF_STEPS.find((p) => p.key === e.key);
      if (step) { e.preventDefault(); setScore(step.score); return; }
      if (e.key === 'Enter' && score !== null) { e.preventDefault(); void onSubmitVote(); return; }
      if (e.key === 's' || e.key === 'S') { e.preventDefault(); void onSkip(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [loading, pair, reveal, score, loadNext, onSubmitVote, onSkip]);

  const activeFilterCount = Number(Boolean(suiteId)) + Number(Boolean(modality)) + Number(includeRetired);
  const progress = reveal?.progress ?? pair?.progress;
  const progressTitle = progress
    ? [
        `${progress.votedPairs} voted`,
        progress.skippedThisSession ? `${progress.skippedThisSession} skipped` : '',
      ].filter(Boolean).join(', ')
    : undefined;

  return (
    <div className="flex flex-col gap-3 pb-24">
      <div className="flex items-center justify-between gap-2">
        <span title={progressTitle} className="text-xs text-muted tabular-nums">
          {progress ? (
            <>
              <strong className="text-ink">{progress.remainingPairs}</strong> remaining
            </>
          ) : 'Blind comparison'}
        </span>
        <FilterButton open={filtersOpen} activeCount={activeFilterCount} onToggle={() => setFiltersOpen((v) => !v)} label="Filter arena pairs" />
      </div>

      {filtersOpen && (
        <div className="flex flex-wrap items-center gap-3 rounded-[22px] border border-line bg-surface p-4 shadow-card">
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
          pair={pair}
          suiteName={resolveSuiteName(suites, suiteId, pair.datasetId)}
          reveal={reveal} score={score} why={why} tags={tags} submitting={submitting}
          mobileSide={mobileSide} uiViewport={uiViewport} uiTheme={uiTheme} displayMode={displayMode} sources={sources}
          focus={focus} onDisplayMode={(m) => void onChangeDisplayMode(m)}
          onMobileSide={setMobileSide} onUiViewport={setUiViewport} onUiTheme={setUiTheme}
          onScore={setScore} onWhy={setWhy} onToggleTag={toggleTag}
          onSkip={() => void onSkip()} onSubmit={() => void onSubmitVote()} onNext={loadNext}
        />
      )}
    </div>
  );
}
