import { useEffect, useState } from 'react';
import { Badge, Button, Field } from '../../ui/index.ts';
import {
  getEvalSession,
  savePreference,
  submitBlindVote,
  type AbSourceBreakdown,
  type AbWinner,
  type BlindPairItem,
  type BlindRevealIdentity,
  type BlindSlotPayload,
  type BlindVoteReveal,
  type BlindVoteWinner,
  type EvalSessionRecord,
} from './api.ts';
import { fmtPct } from './format.ts';

export type ReviewableCase = {
  caseId: string;
  title: string;
  baselineSessionKey: string;
  candidateSessionKey: string;
};

export type AbReviewQueue =
  | { kind: 'server'; items: BlindPairItem[]; initialIndex: number; cases?: ReviewableCase[] }
  | { kind: 'client'; cases: ReviewableCase[]; initialIndex: number; initialSession?: { caseId: string; base: EvalSessionRecord; cand: EvalSessionRecord } };

type VoteRecord = {
  source: 'server' | 'client';
  message: string;
  revealed?: BlindVoteReveal['revealed'];
};

type SlotView = {
  slot: BlindSlotPayload;
  identity?: BlindRevealIdentity;
  runId?: string;
};

type QueueEntry = {
  caseId: string;
  title: string;
  serverItem?: BlindPairItem;
  reviewable?: ReviewableCase;
};

function queueLength(queue: AbReviewQueue): number {
  return queue.kind === 'server' ? queue.items.length : queue.cases.length;
}

function queueEntryAt(queue: AbReviewQueue, index: number): QueueEntry {
  if (queue.kind === 'server') {
    const serverItem = queue.items[index];
    const caseId = serverItem?.caseId ?? '';
    return { caseId, title: serverItem?.title ?? '', serverItem, reviewable: queue.cases?.find((c) => c.caseId === caseId) };
  }
  const reviewable = queue.cases[index];
  return { caseId: reviewable?.caseId ?? '', title: reviewable?.title ?? '', reviewable };
}

function ArtifactInspector({ slot, showVerdict }: { slot: BlindSlotPayload; showVerdict: boolean }) {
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
      {kinds.map(([kind, versions]) => {
        const ordered = [...versions].reverse();
        return (
          <div key={kind} className="flex flex-col gap-1.5">
            {ordered.map((v, i) => (
              <details key={`${kind}-${v.version}`} open={i === 0} className="rounded-lg border border-line bg-soft/40 p-2">
                <summary className="cursor-pointer font-medium text-ink">
                  {kind} v{v.version}
                  {ordered.length > 1 && i === 0 ? ' (latest)' : ''}
                  {showVerdict && v.verdict ? ` · ${v.verdict.passed ? 'passed' : 'failed'} (${v.verdict.score.toFixed(2)})` : ''}
                </summary>
                <pre className="m-0 mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap text-[11px] text-ink">{v.content}</pre>
              </details>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function ResponseCard({ label, view, showIdentity }: { label: string; view: SlotView; showIdentity: boolean }) {
  const id = view.identity;
  const heading = showIdentity && id ? `${label} · ${id.runName}` : label;
  const showModel = Boolean(showIdentity && id?.modelLabel && id.modelLabel !== id.runName);
  return (
    <div className="rounded-xl border border-line bg-surface p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-ink">{heading}</span>
          {showIdentity && id && <Badge tone={id.role === 'candidate' ? 'info' : 'neutral'}>{id.role}</Badge>}
          {showModel && id && <span className="font-mono text-[11px] text-muted">{id.modelLabel}</span>}
        </div>
        {showIdentity && (
          <span className="tabular-nums text-[11px] text-muted">{view.slot.turns}t · {view.slot.usage.output} out</span>
        )}
      </div>
      <ArtifactInspector slot={view.slot} showVerdict={showIdentity} />
    </div>
  );
}

export function AbSummaryBadges({ ab, agreementLabel = 'Agree' }: { ab?: AbSourceBreakdown; agreementLabel?: string }) {
  if (!ab) return null;
  const ag = ab.agreement;
  return (
    <>
      {ab.human.total > 0 && (
        <Badge tone="neutral">Human {fmtPct(ab.human.winRate)} ({ab.human.wins}/{ab.human.ties}/{ab.human.losses})</Badge>
      )}
      {ab.llm.total > 0 && (
        <Badge tone="info">LLM {fmtPct(ab.llm.winRate)} ({ab.llm.wins}/{ab.llm.ties}/{ab.llm.losses})</Badge>
      )}
      {ag && (
        <Badge tone={ag.exactRate != null && ag.exactRate >= 0.8 ? 'success' : 'warning'}>
          {agreementLabel} {fmtPct(ag.exactRate)} (n={ag.overlap})
        </Badge>
      )}
    </>
  );
}

function RunningAgreementBar({ ab }: { ab?: AbSourceBreakdown }) {
  if (!ab || (!ab.human.total && !ab.llm.total && !ab.agreement)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs tabular-nums">
      <span className="font-medium text-ink-2">Running summary</span>
      <AbSummaryBadges ab={ab} agreementLabel="Human–LLM agreement" />
    </div>
  );
}

function QueueHeader({ index, total, title, blind, canToggleBlind, onBlindChange, onPrev, onSkip, onNext, onClose }: {
  index: number; total: number; title: string; blind: boolean; canToggleBlind: boolean;
  onBlindChange: (v: boolean) => void; onPrev: () => void; onSkip: () => void; onNext: () => void; onClose: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <Badge tone="neutral">Case {index + 1} of {total}</Badge>
        <span className="font-semibold text-ink">{title}</span>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-ink-2">
          <input type="checkbox" checked={blind} disabled={!canToggleBlind} onChange={(e) => onBlindChange(e.target.checked)} />
          Blind mode
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="ghost" disabled={index <= 0} onClick={onPrev}>Previous</Button>
        <Button size="sm" variant="ghost" disabled={index >= total - 1} onClick={onSkip}>Skip</Button>
        <Button size="sm" disabled={index >= total - 1} onClick={onNext}>Next</Button>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>
    </div>
  );
}

function VoteActionBar({ note, onNote, disabled, votedMessage, onVote }: {
  note: string; onNote: (v: string) => void; disabled: boolean; votedMessage?: string; onVote: (c: BlindVoteWinner) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Field value={note} onChange={(e) => onNote(e.target.value)} placeholder="Optional preference note" className="min-w-44 flex-1 bg-surface text-xs" />
      <div role="group" aria-label="Preference vote" className="flex items-center gap-1.5">
        <Button disabled={disabled} onClick={() => onVote('a')}>Prefer A</Button>
        <Button disabled={disabled} onClick={() => onVote('tie')}>Tie</Button>
        <Button disabled={disabled} onClick={() => onVote('b')}>Prefer B</Button>
      </div>
      {votedMessage && <span role="status" className="font-medium text-accent-ink">{votedMessage}</span>}
    </div>
  );
}

function resolveSlots(opts: {
  useServerBlind: boolean;
  serverItem?: BlindPairItem;
  voteRec?: VoteRecord;
  loadedSessions?: { base: EvalSessionRecord; cand: EvalSessionRecord };
  baseRunId: string;
  candRunId: string;
  baseName: string;
  candName: string;
  swapped: boolean;
}): { slotA?: SlotView; slotB?: SlotView } {
  if (opts.useServerBlind && opts.serverItem) {
    return {
      slotA: { slot: opts.serverItem.positionA, identity: opts.voteRec?.revealed?.positionA },
      slotB: { slot: opts.serverItem.positionB, identity: opts.voteRec?.revealed?.positionB },
    };
  }
  if (!opts.loadedSessions) return {};
  const baseId: BlindRevealIdentity = { runId: opts.baseRunId, runName: opts.baseName, modelLabel: opts.baseName, role: 'baseline' };
  const candId: BlindRevealIdentity = { runId: opts.candRunId, runName: opts.candName, modelLabel: opts.candName, role: 'candidate' };
  const aIsCand = opts.voteRec?.source === 'client' && opts.voteRec.revealed
    ? opts.voteRec.revealed.positionA.role === 'candidate'
    : opts.swapped;
  const aId = aIsCand ? candId : baseId;
  const bId = aIsCand ? baseId : candId;
  return {
    slotA: { slot: aIsCand ? opts.loadedSessions.cand : opts.loadedSessions.base, identity: aId, runId: aId.runId },
    slotB: { slot: aIsCand ? opts.loadedSessions.base : opts.loadedSessions.cand, identity: bId, runId: bId.runId },
  };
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
      .then(([base, cand]) => {
        if (alive) setCache((prev) => ({ ...prev, [caseInfo.caseId]: { base, cand } }));
      })
      .catch((err) => {
        if (alive) onError?.((err as Error).message);
      });
    return () => { alive = false; };
  }, [needSessions, caseInfo, cache, onError]);

  return { pair, loading };
}

async function persistServerVote(pairToken: string, choice: BlindVoteWinner, note?: string): Promise<{ vote: VoteRecord; abBySource: AbSourceBreakdown }> {
  const res = await submitBlindVote({ pairToken, winner: choice, note });
  const message = choice === 'tie' ? 'Recorded tie' : `Recorded preference: ${res.revealed.winnerName ?? choice.toUpperCase()}`;
  return { vote: { source: 'server', message, revealed: res.revealed }, abBySource: res.abBySource };
}

async function persistClientVote(
  datasetId: string,
  caseId: string,
  choice: BlindVoteWinner,
  blind: boolean,
  slotA: SlotView,
  slotB: SlotView,
  note?: string,
): Promise<{ vote: VoteRecord }> {
  const winner: AbWinner = choice === 'tie' ? 'tie' : choice === 'a' ? 'left' : 'right';
  await savePreference({ datasetId, caseId, leftRunId: slotA.runId!, rightRunId: slotB.runId!, winner, note, blind });
  const winId = choice === 'tie' ? null : choice === 'a' ? slotA.identity! : slotB.identity!;
  const message = winId ? `Recorded preference: ${winId.runName}` : 'Recorded tie';
  return {
    vote: {
      source: 'client',
      message,
      revealed: {
        positionA: slotA.identity!,
        positionB: slotB.identity!,
        winnerRunId: winId?.runId ?? null,
        winnerName: winId?.runName ?? null,
        winnerModelLabel: winId?.modelLabel ?? null,
      },
    },
  };
}

async function persistVote(opts: {
  choice: BlindVoteWinner;
  note: string;
  useServerBlind: boolean;
  serverItem?: BlindPairItem;
  datasetId: string;
  caseId: string;
  blind: boolean;
  slotA?: SlotView;
  slotB?: SlotView;
}): Promise<{ vote: VoteRecord; abBySource?: AbSourceBreakdown } | undefined> {
  const cleanNote = opts.note.trim() || undefined;
  if (opts.useServerBlind && opts.serverItem) return persistServerVote(opts.serverItem.pairToken, opts.choice, cleanNote);
  if (!opts.slotA?.runId || !opts.slotB?.runId || !opts.slotA.identity || !opts.slotB.identity) return undefined;
  return persistClientVote(opts.datasetId, opts.caseId, opts.choice, opts.blind, opts.slotA, opts.slotB, cleanNote);
}

function shouldUseServerBlind(entry: QueueEntry, voteRec: VoteRecord | undefined, blind: boolean): boolean {
  if (voteRec) return voteRec.source === 'server';
  return Boolean(entry.serverItem && (blind || !entry.reviewable));
}

function voteBarState(saving: boolean, voteRec: VoteRecord | undefined, alreadyVoted: boolean, ready: boolean) {
  return {
    disabled: saving || Boolean(voteRec) || alreadyVoted || !ready,
    votedMessage: voteRec?.message ?? (alreadyVoted ? 'Already judged' : undefined),
  };
}

export function AbDiffPanel({
  datasetId, baseRunId, candRunId, baseName, candName, queue, initialAb, onAbUpdate, onClose, onError,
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
  const total = queueLength(queue);
  const [index, setIndex] = useState(() => Math.min(Math.max(0, queue.initialIndex), Math.max(0, total - 1)));
  const [blind, setBlind] = useState(true);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [votes, setVotes] = useState<Record<string, VoteRecord>>({});
  const [ab, setAb] = useState<AbSourceBreakdown | undefined>(initialAb);
  const [coins, setCoins] = useState<Record<string, boolean>>(() => {
    const firstId = queueEntryAt(queue, queue.initialIndex).caseId;
    return firstId ? { [firstId]: Math.random() < 0.5 } : {};
  });

  const entry = queueEntryAt(queue, index);
  const voteRec = votes[entry.caseId];
  const alreadyVoted = Boolean(entry.serverItem?.alreadyVoted);
  const useServerBlind = shouldUseServerBlind(entry, voteRec, blind);
  const { pair: loadedSessions, loading } = useSessionPair(
    entry.reviewable,
    !useServerBlind && Boolean(entry.reviewable),
    queue.kind === 'client' ? queue.initialSession : undefined,
    onError,
  );

  const { slotA, slotB } = resolveSlots({
    useServerBlind, serverItem: entry.serverItem, voteRec, loadedSessions,
    baseRunId, candRunId, baseName, candName, swapped: blind && Boolean(coins[entry.caseId]),
  });

  const moveTo = (nextIdx: number) => {
    const clamped = Math.min(Math.max(0, nextIdx), Math.max(0, total - 1));
    const nextId = queueEntryAt(queue, clamped).caseId;
    if (nextId && !(nextId in coins)) setCoins((prev) => ({ ...prev, [nextId]: Math.random() < 0.5 }));
    setIndex(clamped);
    setNote('');
  };

  const vote = async (choice: BlindVoteWinner) => {
    setSaving(true);
    try {
      const res = await persistVote({ choice, note, useServerBlind, serverItem: entry.serverItem, datasetId, caseId: entry.caseId, blind, slotA, slotB });
      if (!res) return;
      setVotes((prev) => ({ ...prev, [entry.caseId]: res.vote }));
      if (res.abBySource) {
        setAb(res.abBySource);
        onAbUpdate?.(res.abBySource);
      }
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const showIdentity = useServerBlind ? Boolean(voteRec?.revealed) : (!blind || Boolean(voteRec));
  const ready = !loading && Boolean(slotA && slotB);
  const voteUi = voteBarState(saving, voteRec, alreadyVoted, ready);

  return (
    <div role="region" aria-label="Side-by-side A/B diff" className="flex flex-col gap-3 rounded-xl border border-line bg-soft p-3.5 text-xs">
      <QueueHeader
        index={index}
        total={total}
        title={entry.title}
        blind={blind}
        canToggleBlind={queue.kind === 'client' || Boolean(entry.reviewable)}
        onBlindChange={setBlind}
        onPrev={() => moveTo(index - 1)}
        onSkip={() => moveTo(index + 1)}
        onNext={() => moveTo(index + 1)}
        onClose={onClose}
      />

      {!ready ? (
        <p className="m-0 py-4 text-center text-muted">Loading case responses…</p>
      ) : (
        <div className="grid gap-2.5 md:grid-cols-2">
          <ResponseCard label="Response A" view={slotA!} showIdentity={showIdentity} />
          <ResponseCard label="Response B" view={slotB!} showIdentity={showIdentity} />
        </div>
      )}

      <VoteActionBar
        note={note}
        onNote={setNote}
        disabled={voteUi.disabled}
        votedMessage={voteUi.votedMessage}
        onVote={vote}
      />

      <RunningAgreementBar ab={ab} />
    </div>
  );
}
