import { useEffect, useState } from 'react';
import { Badge, Button, Field } from '../../ui/index.ts';
import {
  arenaNext,
  arenaSkip,
  arenaVote,
  fetchArenaPairSources,
  getEvalSession,
  savePreference,
  type AbSourceBreakdown,
  type AbWinner,
  type ArenaWinner,
  type BlindArtifact,
  type BlindPair,
  type BlindSlotPayload,
  type EvalSessionRecord,
} from './api.ts';
import { fmtPct } from './format.ts';
import { RenderedArtifact } from './ArenaArtifactView.tsx';

export type ReviewableCase = {
  caseId: string;
  title: string;
  baselineSessionKey: string;
  candidateSessionKey: string;
};

export type AbReviewQueue =
  | { kind: 'arena'; comparisonId: string; sessionKey?: string; initialPair: BlindPair; cases?: ReviewableCase[] }
  | { kind: 'client'; cases: ReviewableCase[]; initialIndex: number; initialSession?: { caseId: string; base: EvalSessionRecord; cand: EvalSessionRecord } };

type RevealIdentity = { runId: string; runName: string; modelLabel: string; role: 'baseline' | 'candidate' };
type VoteRecord = {
  source: 'arena' | 'client';
  message: string;
  revealed?: { positionA: RevealIdentity; positionB: RevealIdentity };
};

type SlotView = { slot: BlindSlotPayload; blindArtifact?: BlindArtifact; identity?: RevealIdentity; runId?: string };

function slotFromArenaArtifact(artifact: BlindArtifact): BlindSlotPayload {
  const key = artifact.artifactKind || 'output';
  return {
    turns: 0,
    outcome: { status: 'done' },
    usage: { input: 0, cacheRead: 0, output: 0 },
    artifacts: artifact.content ? { [key]: [{ version: 1, content: artifact.content }] } : {},
  };
}

function ArtifactInspector({ slot, showVerdict }: { slot: BlindSlotPayload; showVerdict: boolean }) {
  const [raw, setRaw] = useState(false);
  const kinds = Object.entries(slot.artifacts);
  if (!kinds.length) {
    return (
      <div className="text-[11px] text-muted">
        <p className="m-0">(no sealed artifacts)</p>
        {slot.outcome.reason && <p className="m-0 mt-1 text-danger">{slot.outcome.reason}</p>}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-end">
        <button type="button" onClick={() => setRaw((v) => !v)} className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-accent-ink underline">
          {raw ? 'View card' : 'View raw'}
        </button>
      </div>
      {kinds.map(([kind, versions]) => {
        const ordered = [...versions].reverse();
        return (
          <div key={kind} className="flex flex-col gap-1.5">
            {ordered.map((v, i) => (
              <details key={`${kind}-${v.version}`} open={i === 0} className="rounded-lg border border-line bg-soft/40 p-2">
                <summary className="cursor-pointer font-medium text-ink">
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>
                      {kind} v{v.version}
                      {ordered.length > 1 && i === 0 ? ' (latest)' : ''}
                    </span>
                    {showVerdict && v.verdict && (
                      <Badge tone={v.verdict.passed ? 'success' : 'warning'}>
                        {v.verdict.passed ? 'passed' : 'failed'} ({v.verdict.score.toFixed(2)})
                      </Badge>
                    )}
                  </span>
                </summary>
                <div className="mt-2">
                  <RenderedArtifact content={v.content} artifactKind={kind} sideId={`${kind}-${v.version}`} raw={raw} maxHeightClass="max-h-96" />
                </div>
              </details>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function BlindUiPreview({ label, artifact, sourceText, view, onToggleView }: {
  label: string; artifact: BlindArtifact; sourceText?: string; view: 'preview' | 'source'; onToggleView: () => void;
}) {
  const previewSrc = artifact.previewUrl
    ? `${artifact.previewUrl}${artifact.previewUrl.includes('?') ? '&' : '?'}raw=1`
    : '';
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between text-[11px] text-muted">
        <span>{artifact.kind} preview</span>
        <button type="button" onClick={onToggleView} className="cursor-pointer border-0 bg-transparent p-0 text-accent-ink underline">
          {view === 'preview' ? 'View source' : 'View preview'}
        </button>
      </div>
      {view === 'preview' && previewSrc ? (
        <iframe
          sandbox="allow-scripts"
          src={previewSrc}
          title={`Generated UI preview — ${label}`}
          className="block h-[360px] w-full rounded-lg border border-line bg-white"
        />
      ) : (
        <pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-soft/40 p-2 font-mono text-[11px] text-ink">
          {sourceText ?? 'Loading source…'}
        </pre>
      )}
    </div>
  );
}

const isUiBlindArtifact = (art?: BlindArtifact): art is BlindArtifact =>
  art?.renderModality === 'html' || art?.renderModality === 'a2ui';

function ResponseCardHeader({ label, id, showIdentity, slot }: {
  label: string; id?: RevealIdentity; showIdentity: boolean; slot: BlindSlotPayload;
}) {
  const heading = showIdentity && id ? `${label} — ${id.runName}` : label;
  const showModel = Boolean(showIdentity && id?.modelLabel && id.modelLabel !== id.runName);
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold text-ink">{heading}</span>
        {showIdentity && id && <Badge tone={id.role === 'candidate' ? 'info' : 'neutral'}>{id.role}</Badge>}
        {showModel && id && <span className="font-mono text-[11px] text-muted">{id.modelLabel}</span>}
      </div>
      {showIdentity && slot.turns > 0 && (
        <span title={`${slot.usage.output} output tokens`} className="tabular-nums text-[11px] text-muted">
          {slot.turns} {slot.turns === 1 ? 'turn' : 'turns'}
        </span>
      )}
    </div>
  );
}

function ResponseCard({ label, view, showIdentity, uiView, sourceText, onToggleUiView }: {
  label: string; view: SlotView; showIdentity: boolean;
  uiView?: 'preview' | 'source'; sourceText?: string; onToggleUiView?: () => void;
}) {
  return (
    <div className="rounded-xl border border-line bg-surface p-3">
      <ResponseCardHeader label={label} id={view.identity} showIdentity={showIdentity} slot={view.slot} />
      {isUiBlindArtifact(view.blindArtifact) && onToggleUiView ? (
        <BlindUiPreview label={label} artifact={view.blindArtifact} view={uiView ?? 'preview'} sourceText={sourceText} onToggleView={onToggleUiView} />
      ) : (
        <ArtifactInspector slot={view.slot} showVerdict={showIdentity} />
      )}
    </div>
  );
}

export function AbSummaryBadges({ ab, agreementLabel = 'Agree' }: { ab?: AbSourceBreakdown; agreementLabel?: string }) {
  if (!ab) return null;
  const ag = ab.agreement;
  return (
    <>
      {ab.human.total > 0 && <Badge tone="neutral">Human {fmtPct(ab.human.winRate)} ({ab.human.wins}/{ab.human.ties}/{ab.human.losses})</Badge>}
      {ab.llm.total > 0 && <Badge tone="info">LLM {fmtPct(ab.llm.winRate)} ({ab.llm.wins}/{ab.llm.ties}/{ab.llm.losses})</Badge>}
      {ag && (
        <Badge tone={ag.exactRate != null && ag.exactRate >= 0.8 ? 'success' : 'warning'}>
          {agreementLabel} {fmtPct(ag.exactRate)} (n={ag.overlap})
        </Badge>
      )}
    </>
  );
}

function useSessionPair(
  caseInfo: ReviewableCase | undefined,
  needSessions: boolean,
  initial?: { caseId: string; base: EvalSessionRecord; cand: EvalSessionRecord },
  onError?: (m: string) => void,
) {
  const [cache, setCache] = useState<Record<string, { base: EvalSessionRecord; cand: EvalSessionRecord }>>(() =>
    initial ? { [initial.caseId]: { base: initial.base, cand: initial.cand } } : {},
  );
  const pair = caseInfo ? cache[caseInfo.caseId] : undefined;
  const loading = Boolean(needSessions && caseInfo && !pair);

  useEffect(() => {
    if (!needSessions || !caseInfo || cache[caseInfo.caseId]) return;
    let alive = true;
    Promise.all([getEvalSession(caseInfo.baselineSessionKey), getEvalSession(caseInfo.candidateSessionKey)])
      .then(([base, cand]) => { if (alive) setCache((prev) => ({ ...prev, [caseInfo.caseId]: { base, cand } })); })
      .catch((err) => { if (alive) onError?.((err as Error).message); });
    return () => { alive = false; };
  }, [needSessions, caseInfo, cache, onError]);

  return { pair, loading };
}

function resolveSlots(args: {
  isArena: boolean;
  arenaPair?: BlindPair;
  voteRec?: VoteRecord;
  loadedSessions?: { base: EvalSessionRecord; cand: EvalSessionRecord };
  baseRunId: string;
  candRunId: string;
  baseName: string;
  candName: string;
  swapped: boolean;
}): { slotA?: SlotView; slotB?: SlotView } {
  if (args.isArena && args.arenaPair?.sideA && args.arenaPair.sideB) {
    return {
      slotA: { slot: slotFromArenaArtifact(args.arenaPair.sideA.artifact), blindArtifact: args.arenaPair.sideA.artifact, identity: args.voteRec?.revealed?.positionA },
      slotB: { slot: slotFromArenaArtifact(args.arenaPair.sideB.artifact), blindArtifact: args.arenaPair.sideB.artifact, identity: args.voteRec?.revealed?.positionB },
    };
  }
  if (!args.loadedSessions) return {};
  const baseId: RevealIdentity = { runId: args.baseRunId, runName: args.baseName, modelLabel: args.baseName, role: 'baseline' };
  const candId: RevealIdentity = { runId: args.candRunId, runName: args.candName, modelLabel: args.candName, role: 'candidate' };
  const aId = args.swapped ? candId : baseId;
  const bId = args.swapped ? baseId : candId;
  return {
    slotA: { slot: args.swapped ? args.loadedSessions.cand : args.loadedSessions.base, identity: aId, runId: aId.runId },
    slotB: { slot: args.swapped ? args.loadedSessions.base : args.loadedSessions.cand, identity: bId, runId: bId.runId },
  };
}

function toRevealIdentity(side: { runId: string; modelId: string }, baseRunId: string, baseName: string, candName: string): RevealIdentity {
  const isBase = side.runId === baseRunId;
  return { runId: side.runId, runName: isBase ? baseName : candName, modelLabel: side.modelId, role: isBase ? 'baseline' : 'candidate' };
}

function voteMessage(choice: ArenaWinner, posA: RevealIdentity, posB: RevealIdentity): string {
  if (choice === 'tie') return 'Recorded tie';
  return `Recorded preference: ${choice === 'a' ? posA.runName : posB.runName}`;
}

async function persistAbVote(args: {
  choice: ArenaWinner;
  cleanNote?: string;
  isArena: boolean;
  pairToken?: string;
  sessionKey: string;
  slotA?: SlotView;
  slotB?: SlotView;
  datasetId: string;
  caseId: string;
  baseRunId: string;
  baseName: string;
  candName: string;
  blind: boolean;
}): Promise<VoteRecord | null> {
  if (args.isArena && args.pairToken) {
    const score = args.choice === 'a' ? -1 : args.choice === 'b' ? 1 : 0;
    const res = await arenaVote(args.pairToken, { score, why: args.cleanNote ?? null, sessionKey: args.sessionKey });
    const positionA = toRevealIdentity(res.sideA, args.baseRunId, args.baseName, args.candName);
    const positionB = toRevealIdentity(res.sideB, args.baseRunId, args.baseName, args.candName);
    return { source: 'arena', message: voteMessage(args.choice, positionA, positionB), revealed: { positionA, positionB } };
  }
  if (!args.slotA?.runId || !args.slotB?.runId || !args.slotA.identity || !args.slotB.identity) return null;
  const winner: AbWinner = args.choice === 'tie' ? 'tie' : args.choice === 'a' ? 'left' : 'right';
  await savePreference({ datasetId: args.datasetId, caseId: args.caseId, leftRunId: args.slotA.runId, rightRunId: args.slotB.runId, winner, note: args.cleanNote, blind: args.blind });
  return {
    source: 'client',
    message: voteMessage(args.choice, args.slotA.identity, args.slotB.identity),
    revealed: { positionA: args.slotA.identity, positionB: args.slotB.identity },
  };
}

function AbDiffHeader({ index, total, title, blind, blindDisabled, isClient, nextDisabled, onBlind, onPrev, onNext, onClose }: {
  index: number; total: number; title: string; blind: boolean; blindDisabled: boolean;
  isClient: boolean; nextDisabled: boolean;
  onBlind: (v: boolean) => void; onPrev: () => void; onNext: () => void; onClose: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <Badge tone="neutral">Case {Math.min(index + 1, Math.max(1, total))} of {Math.max(1, total)}</Badge>
        <span className="font-semibold text-ink">{title}</span>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-ink-2">
          <input type="checkbox" checked={blind} disabled={blindDisabled} onChange={(e) => onBlind(e.target.checked)} />
          Blind mode
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {isClient && <Button size="sm" variant="ghost" disabled={index <= 0} onClick={onPrev}>Previous</Button>}
        <Button size="sm" disabled={nextDisabled} onClick={onNext}>Next</Button>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>
    </div>
  );
}

function AbVoteControls({ note, disabled, voteRec, onNote, onVote }: {
  note: string; disabled: boolean; voteRec?: VoteRecord;
  onNote: (v: string) => void; onVote: (c: ArenaWinner) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Field value={note} onChange={(e) => onNote(e.target.value)} placeholder="Optional preference note" className="min-w-44 flex-1 bg-surface text-xs" />
      <div role="group" aria-label="Preference vote" className="flex items-center gap-1.5">
        <Button disabled={disabled} onClick={() => onVote('a')}>Prefer A</Button>
        <Button disabled={disabled} onClick={() => onVote('tie')}>Tie</Button>
        <Button disabled={disabled} onClick={() => onVote('b')}>Prefer B</Button>
      </div>
      {voteRec && <span role="status" className="font-medium text-accent-ink">{voteRec.message}</span>}
    </div>
  );
}

function derivePanelContext(queue: AbReviewQueue, arenaPair: BlindPair | undefined, index: number, blind: boolean) {
  const isArena = queue.kind === 'arena' && Boolean(arenaPair && !arenaPair.exhausted && blind);
  const clientCase = queue.kind === 'client' ? queue.cases[index] : queue.cases?.find((c) => c.caseId === arenaPair?.caseId);
  const caseId = isArena ? (arenaPair?.caseId ?? '') : (clientCase?.caseId ?? '');
  const title = isArena ? (arenaPair?.prompt ?? caseId) : (clientCase?.title ?? '');
  const total = queue.kind === 'arena' ? (arenaPair?.progress.eligiblePairs ?? 1) : queue.cases.length;
  const nextDisabled = queue.kind === 'client' ? index >= total - 1 : Boolean(arenaPair?.exhausted);
  return { isArena, clientCase, caseId, title, total, nextDisabled };
}

function initialCoinsFor(queue: AbReviewQueue): Record<string, boolean> {
  const firstId = queue.kind === 'client' ? queue.cases[queue.initialIndex]?.caseId : undefined;
  return firstId ? { [firstId]: Math.random() < 0.5 } : {};
}

function hasAbSummary(ab?: AbSourceBreakdown): boolean {
  return Boolean(ab && (ab.human.total > 0 || ab.llm.total > 0 || ab.agreement));
}

export function AbDiffPanel({
  datasetId, baseRunId, candRunId, baseName, candName, queue, initialAb, onClose, onError,
}: {
  datasetId: string;
  baseRunId: string;
  candRunId: string;
  baseName: string;
  candName: string;
  queue: AbReviewQueue;
  initialAb?: AbSourceBreakdown;
  onAbUpdate?: (ab: AbSourceBreakdown) => void;
  onClose: () => void;
  onError: (m: string) => void;
}) {
  const [sessionKey] = useState(() => (queue.kind === 'arena' && queue.sessionKey ? queue.sessionKey : `cmp_${Math.random().toString(36).slice(2, 10)}`));
  const [arenaPair, setArenaPair] = useState<BlindPair | undefined>(queue.kind === 'arena' ? queue.initialPair : undefined);
  const [index, setIndex] = useState(() => (queue.kind === 'client' ? Math.max(0, queue.initialIndex) : 0));
  const [blind, setBlind] = useState(true);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [votes, setVotes] = useState<Record<string, VoteRecord>>({});
  const [coins, setCoins] = useState<Record<string, boolean>>(() => initialCoinsFor(queue));
  const [uiView, setUiView] = useState<'preview' | 'source'>('preview');
  const [uiSources, setUiSources] = useState<{ a?: string; b?: string }>({});

  const ctx = derivePanelContext(queue, arenaPair, index, blind);
  const voteRec = votes[ctx.caseId];
  const { pair: loadedSessions, loading } = useSessionPair(
    ctx.clientCase,
    !ctx.isArena && Boolean(ctx.clientCase),
    queue.kind === 'client' ? queue.initialSession : undefined,
    onError,
  );
  const { slotA, slotB } = resolveSlots({
    isArena: ctx.isArena, arenaPair, voteRec, loadedSessions, baseRunId, candRunId, baseName, candName,
    swapped: blind && Boolean(coins[ctx.caseId]),
  });

  const toggleUiView = async () => {
    const nextView = uiView === 'preview' ? 'source' : 'preview';
    setUiView(nextView);
    if (nextView !== 'source' || !arenaPair?.pairToken || (uiSources.a && uiSources.b)) return;
    try {
      setUiSources(await fetchArenaPairSources(arenaPair.pairToken));
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const advance = async (delta: number) => {
    if (queue.kind === 'arena') {
      try {
        if (!voteRec && arenaPair?.pairToken) await arenaSkip(arenaPair.pairToken, sessionKey);
        setArenaPair(await arenaNext({ comparisonId: queue.comparisonId, sessionKey }));
        setIndex((i) => i + 1);
        setNote('');
        setUiView('preview');
        setUiSources({});
      } catch (err) {
        onError((err as Error).message);
      }
      return;
    }
    const clamped = Math.min(Math.max(0, index + delta), Math.max(0, ctx.total - 1));
    const nextId = queue.cases[clamped]?.caseId;
    if (nextId && !(nextId in coins)) setCoins((prev) => ({ ...prev, [nextId]: Math.random() < 0.5 }));
    setIndex(clamped);
    setNote('');
  };

  const vote = async (choice: ArenaWinner) => {
    setSaving(true);
    try {
      const rec = await persistAbVote({
        choice, cleanNote: note.trim() || undefined, isArena: ctx.isArena, pairToken: arenaPair?.pairToken,
        sessionKey, slotA, slotB, datasetId, caseId: ctx.caseId, baseRunId, baseName, candName, blind,
      });
      if (rec) setVotes((prev) => ({ ...prev, [ctx.caseId]: rec }));
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const showIdentity = ctx.isArena ? Boolean(voteRec?.revealed) : (!blind || Boolean(voteRec));
  const ready = !loading && Boolean(slotA && slotB);

  return (
    <div role="region" aria-label="Side-by-side A/B diff" className="flex flex-col gap-3 rounded-xl border border-line bg-soft p-3.5 text-xs">
      <AbDiffHeader
        index={index}
        total={ctx.total}
        title={ctx.title}
        blind={blind}
        blindDisabled={queue.kind === 'arena' && !ctx.clientCase}
        isClient={queue.kind === 'client'}
        nextDisabled={ctx.nextDisabled}
        onBlind={setBlind}
        onPrev={() => void advance(-1)}
        onNext={() => void advance(1)}
        onClose={onClose}
      />

      {!ready ? (
        <p className="m-0 py-4 text-center text-muted">Loading case responses…</p>
      ) : (
        <div className="grid gap-2.5 md:grid-cols-2">
          <ResponseCard label="Response A" view={slotA!} showIdentity={showIdentity} uiView={uiView} sourceText={uiSources.a} onToggleUiView={() => void toggleUiView()} />
          <ResponseCard label="Response B" view={slotB!} showIdentity={showIdentity} uiView={uiView} sourceText={uiSources.b} onToggleUiView={() => void toggleUiView()} />
        </div>
      )}

      <AbVoteControls note={note} disabled={saving || Boolean(voteRec) || !ready} voteRec={voteRec} onNote={setNote} onVote={(c) => void vote(c)} />

      {hasAbSummary(initialAb) && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs tabular-nums">
          <span className="font-medium text-ink-2">Running summary</span>
          <AbSummaryBadges ab={initialAb} agreementLabel="Human–LLM agreement" />
        </div>
      )}
    </div>
  );
}
