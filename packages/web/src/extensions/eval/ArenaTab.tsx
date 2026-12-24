import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, EmptyState, FilterButton, Select, ToggleChip } from '../../ui/index.ts';
import {
  arenaNext,
  arenaSkip,
  arenaVote,
  getArenaSideSource,
  type BlindPair,
  type BlindSide,
  type EvalSuite,
  type Modality,
  type PostVoteReveal,
  type RevealedSide,
} from './api.ts';
import { fmtDuration, fmtPct } from './format.ts';

const PREF_STEPS: ReadonlyArray<{ score: number; label: string; short: string }> = [
  { score: -1, label: 'Strong A', short: '−1' },
  { score: -0.5, label: 'Lean A', short: '−0.5' },
  { score: 0, label: 'Tie', short: '0' },
  { score: 0.5, label: 'Lean B', short: '+0.5' },
  { score: 1, label: 'Strong B', short: '+1' },
];

const UI_TAGS = ['Cleaner hierarchy', 'Too cluttered', 'Better mobile layout', 'Calm style', 'Too many buttons', 'One clear action'];
const TEXT_TAGS = ['Clearer', 'More helpful', 'Better structure', 'Too verbose', 'Code works', 'Tone fits', 'Too hedgy'];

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

function SidePanel({ label, side, revealedModel, viewport, theme, view, sourceText, hiddenOnMobile }: {
  label: 'A' | 'B'; side: BlindSide; revealedModel?: string;
  viewport: 'desktop' | 'mobile'; theme: 'light' | 'dark'; view: 'preview' | 'source';
  sourceText?: string; hiddenOnMobile: boolean;
}) {
  const isUi = side.artifact.renderModality === 'html' || side.artifact.renderModality === 'a2ui';
  const previewSrc = side.artifact.previewUrl
    ? `${side.artifact.previewUrl}${side.artifact.previewUrl.includes('?') ? '&' : '?'}raw=1&theme=${theme}`
    : '';
  return (
    <article className={`overflow-hidden rounded-xl border border-line bg-surface ${hiddenOnMobile ? 'hidden sm:block' : 'block'}`}>
      <div className="flex items-center gap-2 border-b border-line bg-soft px-3.5 py-2.5 text-xs">
        <strong className="text-sm text-ink">Model {label}{revealedModel ? ` · ${revealedModel}` : ''}</strong>
        <Badge tone={revealedModel ? 'accent' : 'neutral'}>{revealedModel ? 'Revealed' : isUi ? 'Anonymous · Generated UI' : 'Anonymous'}</Badge>
      </div>
      {isUi ? (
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
      ) : (
        <div className="p-4 text-[14px] leading-relaxed text-ink">
          <pre className="m-0 max-h-[420px] overflow-auto whitespace-pre-wrap font-sans text-[13.5px] leading-6 text-ink">
            {side.artifact.content || '(empty response)'}
          </pre>
        </div>
      )}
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

const scoreHint = (score: number | null) => {
  if (score === null) return 'Pick a strength to submit';
  if (score === 0) return 'Tie — equally good';
  return score < 0 ? `Prefer A (${score})` : `Prefer B (+${score})`;
};

function ArenaVoteCard({ score, why, tags, quickTags, submitting, onScore, onWhy, onToggleTag, onSkip, onSubmit }: {
  score: number | null; why: string; tags: string[]; quickTags: string[]; submitting: boolean;
  onScore: (v: number) => void; onWhy: (v: string) => void; onToggleTag: (t: string) => void;
  onSkip: () => void; onSubmit: () => void;
}) {
  return (
    <Card>
      <h3 className="m-0 text-[15px] font-semibold text-ink">Which answer do you prefer?</h3>
      <p className="m-0 mt-1 text-xs text-muted">Tap a strength — maps to a graded score from −1 (strongly A) to +1 (strongly B).</p>

      <div role="radiogroup" aria-label="Preference from -1 to +1" className="mt-3 grid grid-cols-5 gap-1.5 sm:gap-2">
        {PREF_STEPS.map((step) => {
          const selected = score === step.score;
          return (
            <button
              key={step.score}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onScore(step.score)}
              className={`focus-ring cursor-pointer rounded-xl border px-1.5 py-2.5 text-center transition ${selected ? 'border-accent bg-soft font-semibold text-ink ring-1 ring-accent' : 'border-line bg-surface text-ink-2 hover:border-line-strong'}`}
            >
              <div className="font-mono text-xs font-bold sm:text-sm">{step.short}</div>
              <div className="mt-0.5 text-[10.5px] text-muted sm:text-xs">{step.label}</div>
            </button>
          );
        })}
      </div>

      <label className="mt-3 block text-xs font-semibold text-ink">
        Why? <span className="font-normal text-muted">Optional — teaches your Taste Profile.</span>
        <input
          value={why}
          onChange={(e) => onWhy(e.target.value)}
          maxLength={500}
          placeholder="e.g. B gets straight to the point with a cleaner structure"
          className="mt-1.5 block w-full rounded-xl border border-line bg-surface px-3 py-2 text-xs text-ink"
        />
      </label>

      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {quickTags.map((t) => (
          <ToggleChip key={t} active={tags.includes(t)} onToggle={() => onToggleTag(t)}>{t}</ToggleChip>
        ))}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button onClick={onSkip}>Skip this pair</Button>
        <span className="ml-auto text-xs text-muted">{scoreHint(score)}</span>
        <Button variant="primary" disabled={score === null || submitting} onClick={onSubmit}>
          {submitting ? 'Submitting…' : 'Submit vote & reveal'}
        </Button>
      </div>
    </Card>
  );
}

function ArenaRevealCard({ reveal, onNext }: { reveal: PostVoteReveal; onNext: () => void }) {
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-[15px] font-semibold text-ink">Vote recorded — here&apos;s who they were</h3>
        <Badge tone="accent">Score {reveal.score > 0 ? `+${reveal.score}` : reveal.score} ({reveal.derivedWinner.toUpperCase()})</Badge>
      </div>
      <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
        <RevealBox label="A" side={reveal.sideA} preferred={reveal.derivedWinner === 'a'} />
        <RevealBox label="B" side={reveal.sideB} preferred={reveal.derivedWinner === 'b'} />
      </div>
      <div className="mt-4 flex items-center justify-between gap-2">
        <span className="text-xs text-muted">{reveal.progress.remainingPairs > 0 ? `${reveal.progress.remainingPairs} more pairs ready.` : 'That was the last pair.'}</span>
        <Button variant="primary" onClick={onNext}>Next pair →</Button>
      </div>
    </Card>
  );
}

function ArenaPairBody({ pair, reveal, score, why, tags, submitting, mobileSide, uiViewport, uiTheme, uiView, sources, onMobileSide, onUiViewport, onUiTheme, onUiView, onScore, onWhy, onToggleTag, onSkip, onSubmit, onNext }: {
  pair: BlindPair; reveal: PostVoteReveal | null; score: number | null; why: string; tags: string[]; submitting: boolean;
  mobileSide: 'A' | 'B'; uiViewport: 'desktop' | 'mobile'; uiTheme: 'light' | 'dark'; uiView: 'preview' | 'source';
  sources: { a?: string; b?: string };
  onMobileSide: (s: 'A' | 'B') => void; onUiViewport: (v: 'desktop' | 'mobile') => void;
  onUiTheme: (t: 'light' | 'dark') => void; onUiView: (v: 'preview' | 'source') => void;
  onScore: (v: number) => void; onWhy: (v: string) => void; onToggleTag: (t: string) => void;
  onSkip: () => void; onSubmit: () => void; onNext: () => void;
}) {
  if (!pair.sideA || !pair.sideB || !pair.pairToken) return null;
  const isUiPair = isUiArtifact(pair.sideA) || isUiArtifact(pair.sideB);
  return (
    <>
      <Card>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge tone="neutral">{pair.datasetId}</Badge>
          <span className="font-mono text-muted">{pair.caseId}</span>
          <span className="ml-auto text-muted">Identities hidden until you vote</span>
        </div>
        <p className="m-0 mt-2 text-[15.5px] leading-relaxed text-ink">{pair.prompt}</p>
      </Card>

      <div role="tablist" aria-label="Choose model output on mobile" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-soft p-1 sm:hidden">
        <button type="button" role="tab" aria-selected={mobileSide === 'A'} onClick={() => onMobileSide('A')} className={`cursor-pointer rounded-lg border-0 py-2 text-xs font-semibold ${mobileSide === 'A' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Model A</button>
        <button type="button" role="tab" aria-selected={mobileSide === 'B'} onClick={() => onMobileSide('B')} className={`cursor-pointer rounded-lg border-0 py-2 text-xs font-semibold ${mobileSide === 'B' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}>Model B</button>
      </div>

      {isUiPair && (
        <UiControlBar viewport={uiViewport} theme={uiTheme} view={uiView} onViewport={onUiViewport} onTheme={onUiTheme} onView={onUiView} />
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <SidePanel label="A" side={pair.sideA} revealedModel={reveal?.sideA.modelId} viewport={uiViewport} theme={uiTheme} view={uiView} sourceText={sources.a} hiddenOnMobile={mobileSide !== 'A'} />
        <SidePanel label="B" side={pair.sideB} revealedModel={reveal?.sideB.modelId} viewport={uiViewport} theme={uiTheme} view={uiView} sourceText={sources.b} hiddenOnMobile={mobileSide !== 'B'} />
      </div>

      {reveal ? (
        <ArenaRevealCard reveal={reveal} onNext={onNext} />
      ) : (
        <ArenaVoteCard
          score={score} why={why} tags={tags} quickTags={isUiPair ? UI_TAGS : TEXT_TAGS} submitting={submitting}
          onScore={onScore} onWhy={onWhy} onToggleTag={onToggleTag} onSkip={onSkip} onSubmit={onSubmit}
        />
      )}
    </>
  );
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
  const [uiTheme, setUiTheme] = useState<'light' | 'dark'>('light');
  const [uiView, setUiView] = useState<'preview' | 'source'>('preview');
  const [sources, setSources] = useState<{ a?: string; b?: string }>({});
  const [reloadTick, setReloadTick] = useState(0);

  const fetchNextPair = useCallback(() => arenaNext({
    sessionKey,
    ...(suiteId && { suiteId }),
    ...(modality && { modality }),
  }), [sessionKey, suiteId, modality]);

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
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        onError((err as Error).message);
        setLoading(false);
      });
    return () => { alive = false; };
  }, [fetchNextPair, reloadTick, onError]);

  const loadNext = () => { setLoading(true); setReloadTick((n) => n + 1); };

  const onSwitchUiView = async (nextView: 'preview' | 'source') => {
    setUiView(nextView);
    if (nextView !== 'source' || !pair?.pairToken || (sources.a && sources.b)) return;
    try {
      const [sa, sb] = await Promise.all([getArenaSideSource(pair.pairToken, 'a'), getArenaSideSource(pair.pairToken, 'b')]);
      setSources({ a: sa.content ?? '', b: sb.content ?? '' });
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const toggleTag = (t: string) => setTags((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : cur.length < 5 ? [...cur, t] : cur));

  const onSubmitVote = async () => {
    if (score === null || !pair?.pairToken) return;
    setSubmitting(true);
    try {
      setReveal(await arenaVote(pair.pairToken, { score, why: why.trim() || null, tags, sessionKey }));
      onVoted?.();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const onSkip = async () => {
    if (!pair?.pairToken) return;
    try {
      await arenaSkip(pair.pairToken, sessionKey);
      loadNext();
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const activeFilterCount = Number(Boolean(suiteId)) + Number(Boolean(modality));
  const progress = reveal?.progress ?? pair?.progress;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h2 className="m-0 text-[18px] font-semibold text-ink">Blind Arena</h2>
          <p className="m-0 mt-0.5 text-xs text-muted">Same prompt, two anonymous models. Vote first — identities reveal after.</p>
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
          pair={pair} reveal={reveal} score={score} why={why} tags={tags} submitting={submitting}
          mobileSide={mobileSide} uiViewport={uiViewport} uiTheme={uiTheme} uiView={uiView} sources={sources}
          onMobileSide={setMobileSide} onUiViewport={setUiViewport} onUiTheme={setUiTheme}
          onUiView={(v) => void onSwitchUiView(v)} onScore={setScore} onWhy={setWhy} onToggleTag={toggleTag}
          onSkip={() => void onSkip()} onSubmit={() => void onSubmitVote()} onNext={loadNext}
        />
      )}
    </div>
  );
}
