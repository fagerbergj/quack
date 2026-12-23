import { randomBytes, randomInt } from 'node:crypto';
import { summarizeAbBySource } from './ab-judge.ts';
import { resolveEvalSessionDir } from './agent-runner.ts';
import { BadRequest, Conflict, NotFound } from './app-validation.ts';
import { subjectLabel } from './dashboard.ts';
import { readSession } from './record.ts';
import type { EvalStore } from './store.ts';
import type {
  AbWinner,
  BlindPairItem,
  BlindQueueResponse,
  BlindRevealIdentity,
  BlindSlotPayload,
  BlindVoteReveal,
  BlindVoteWinner,
  EvalRun,
  EvalTrial,
} from './types.ts';

export type BlindAbContext = {
  store: EvalStore;
  sessionsDir?: string;
  readAbOutput?: (sessionKey: string) => Promise<string | undefined>;
  coinFlip?: () => boolean;
};

const EMPTY_USAGE = { input: 0, cacheRead: 0, output: 0 };

function fallbackPayload(trial: EvalTrial | undefined, text?: string): BlindSlotPayload {
  const usage = trial
    ? { input: trial.metrics.tokens.input, cacheRead: trial.metrics.tokens.cacheRead, output: trial.metrics.tokens.output }
    : { ...EMPTY_USAGE };
  const artifacts: BlindSlotPayload['artifacts'] = text ? { output: [{ version: 1, content: text }] } : {};
  return { turns: trial?.metrics.turns ?? 0, outcome: { status: trial?.status ?? 'unknown' }, usage, artifacts };
}

async function readBlindSlot(trial: EvalTrial | undefined, ctx: BlindAbContext): Promise<BlindSlotPayload> {
  const key = trial?.sessionKey;
  if (key && ctx.sessionsDir && key.startsWith('eval:') && !key.includes('..')) {
    const dir = resolveEvalSessionDir(ctx.sessionsDir, key);
    if (dir) {
      const rec = await readSession(dir);
      // Omit sessionKey and judge verdicts from wire payload so run identity and judge bias stay hidden.
      const artifacts: BlindSlotPayload['artifacts'] = Object.fromEntries(
        Object.entries(rec.artifacts).map(([k, vs]) => [k, vs.map(({ version, content }) => ({ version, content }))]),
      );
      const outcome = 'reason' in rec.outcome && rec.outcome.reason
        ? { status: rec.outcome.status, reason: rec.outcome.reason }
        : { status: rec.outcome.status };
      return { turns: rec.turns, outcome, usage: rec.usage, artifacts };
    }
  }
  if (key && ctx.readAbOutput) {
    const text = await ctx.readAbOutput(key);
    if (text !== undefined) return fallbackPayload(trial, text);
  }
  return fallbackPayload(trial);
}

function firstTrialByCase(trials: EvalTrial[]): Map<string, EvalTrial> {
  const map = new Map<string, EvalTrial>();
  for (const t of trials) {
    if (!map.has(t.caseId) || t.repeatIndex === 0) map.set(t.caseId, t);
  }
  return map;
}

function validatePairRuns(store: EvalStore, leftRunId: string, rightRunId: string): [EvalRun, EvalRun] {
  if (leftRunId === rightRunId) throw new BadRequest('leftRunId and rightRunId must be different runs');
  const [left, right] = [store.getRun(leftRunId), store.getRun(rightRunId)];
  if (!left) throw new NotFound(`no such run: ${leftRunId}`);
  if (!right) throw new NotFound(`no such run: ${rightRunId}`);
  if (left.datasetId !== right.datasetId) throw new BadRequest('leftRunId and rightRunId must belong to the same dataset');
  return [left, right];
}

async function mintBlindPair(
  ctx: BlindAbContext,
  left: EvalRun,
  right: EvalRun,
  caseId: string,
  title: string,
  leftTrial: EvalTrial | undefined,
  rightTrial: EvalTrial | undefined,
  alreadyVoted?: boolean,
): Promise<BlindPairItem> {
  const swapped = ctx.coinFlip ? ctx.coinFlip() : randomInt(2) === 1;
  const posA = swapped ? { runId: right.id, trial: rightTrial } : { runId: left.id, trial: leftTrial };
  const posB = swapped ? { runId: left.id, trial: leftTrial } : { runId: right.id, trial: rightTrial };
  const [positionA, positionB] = await Promise.all([readBlindSlot(posA.trial, ctx), readBlindSlot(posB.trial, ctx)]);
  const pairToken = `bp_${randomBytes(16).toString('hex')}`;
  ctx.store.createBlindPair({
    token: pairToken,
    datasetId: left.datasetId,
    caseId,
    leftRunId: left.id,
    rightRunId: right.id,
    positionARunId: posA.runId,
    positionBRunId: posB.runId,
  });
  return { pairToken, caseId, title, positionA, positionB, ...(alreadyVoted !== undefined && { alreadyVoted }) };
}

function hasHumanPreference(store: EvalStore, datasetId: string, caseId: string, leftRunId: string, rightRunId: string): boolean {
  return store.listPreferences({ datasetId, leftRunId, rightRunId })
    .some((p) => p.caseId === caseId && (p.source ?? 'human') === 'human');
}

/** Creates one wire-blinded A/B pair backed by an opaque server-side token. */
export async function createBlindPairForCase(
  ctx: BlindAbContext,
  input: { leftRunId: string; rightRunId: string; caseId: string },
): Promise<BlindPairItem> {
  const [left, right] = validatePairRuns(ctx.store, input.leftRunId, input.rightRunId);
  const leftTrial = firstTrialByCase(ctx.store.listTrials(left.id)).get(input.caseId);
  const rightTrial = firstTrialByCase(ctx.store.listTrials(right.id)).get(input.caseId);
  if (!leftTrial || !rightTrial) throw new NotFound(`case ${input.caseId} not found in both runs`);
  const caseMeta = ctx.store.getVersionCases(left.datasetId, left.datasetVersion).find((c) => c.id === input.caseId);
  const humanVoted = hasHumanPreference(ctx.store, left.datasetId, input.caseId, left.id, right.id);
  return mintBlindPair(ctx, left, right, input.caseId, caseMeta?.title ?? input.caseId, leftTrial, rightTrial, humanVoted);
}

/** Builds a sequential wire-blinded review queue for a comparison report. */
export async function buildBlindQueue(
  ctx: BlindAbContext,
  comparisonId: string,
  unvotedOnly = false,
): Promise<BlindQueueResponse> {
  const cmp = ctx.store.getComparison(comparisonId);
  if (!cmp) throw new NotFound('no such comparison');
  const [base, cand] = validatePairRuns(ctx.store, cmp.baselineRunId, cmp.candidateRunId);
  const baseTrials = firstTrialByCase(ctx.store.listTrials(base.id));
  const candTrials = firstTrialByCase(ctx.store.listTrials(cand.id));
  const prefs = ctx.store.listPreferences({ datasetId: base.datasetId, leftRunId: base.id, rightRunId: cand.id });
  const votedIds = new Set(prefs.filter((p) => (p.source ?? 'human') === 'human').map((p) => p.caseId));
  const eligible = cmp.cases.filter((c) => baseTrials.has(c.caseId) && candTrials.has(c.caseId));
  const selected = unvotedOnly ? eligible.filter((c) => !votedIds.has(c.caseId)) : eligible;
  const items = await Promise.all(
    selected.map((c) => mintBlindPair(ctx, base, cand, c.caseId, c.title, baseTrials.get(c.caseId), candTrials.get(c.caseId), votedIds.has(c.caseId))),
  );
  return {
    comparisonId: cmp.id,
    datasetId: base.datasetId,
    totalCases: eligible.length,
    votedCases: eligible.filter((c) => votedIds.has(c.caseId)).length,
    items,
    abBySource: summarizeAbBySource(base.id, cand.id, prefs),
  };
}

function identityFor(run: EvalRun, role: 'baseline' | 'candidate'): BlindRevealIdentity {
  return { runId: run.id, runName: run.name, modelLabel: subjectLabel(run.subject), role };
}

function mapBlindWinner(winner: BlindVoteWinner, positionARunId: string, leftRunId: string): AbWinner {
  if (winner === 'tie') return 'tie';
  const aIsLeft = positionARunId === leftRunId;
  return winner === 'a' ? (aIsLeft ? 'left' : 'right') : (aIsLeft ? 'right' : 'left');
}

function buildVoteReveal(
  store: EvalStore,
  pair: { leftRunId: string; rightRunId: string; positionARunId: string; positionBRunId: string },
  winner: BlindVoteWinner,
): BlindVoteReveal['revealed'] {
  const leftId = identityFor(store.getRun(pair.leftRunId)!, 'baseline');
  const rightId = identityFor(store.getRun(pair.rightRunId)!, 'candidate');
  const positionA = pair.positionARunId === pair.leftRunId ? leftId : rightId;
  const positionB = pair.positionBRunId === pair.leftRunId ? leftId : rightId;
  const winningIdentity = winner === 'tie' ? null : winner === 'a' ? positionA : positionB;
  return {
    positionA,
    positionB,
    winnerRunId: winningIdentity?.runId ?? null,
    winnerName: winningIdentity?.runName ?? null,
    winnerModelLabel: winningIdentity?.modelLabel ?? null,
  };
}

/** Records a human vote against an opaque blind pair token and reveals identities + running agreement. */
export function submitBlindVote(
  store: EvalStore,
  input: { pairToken: string; winner: unknown; note?: string },
): BlindVoteReveal {
  const winner = input.winner;
  if (winner !== 'a' && winner !== 'b' && winner !== 'tie') {
    throw new BadRequest('winner must be "a", "b", or "tie"');
  }
  const pair = store.getBlindPair(input.pairToken);
  if (!pair) throw new NotFound('no such blind pair token');
  if (hasHumanPreference(store, pair.datasetId, pair.caseId, pair.leftRunId, pair.rightRunId)) {
    throw new Conflict('case has already been judged by a human');
  }
  if (!store.markBlindPairVoted(pair.token)) throw new Conflict('blind pair has already been voted');
  const preference = store.savePreference({
    datasetId: pair.datasetId,
    caseId: pair.caseId,
    leftRunId: pair.leftRunId,
    rightRunId: pair.rightRunId,
    winner: mapBlindWinner(winner, pair.positionARunId, pair.leftRunId),
    note: input.note?.trim() || undefined,
    blind: true,
    source: 'human',
  });
  const prefs = store.listPreferences({ datasetId: pair.datasetId, leftRunId: pair.leftRunId, rightRunId: pair.rightRunId });
  const abBySource = summarizeAbBySource(pair.leftRunId, pair.rightRunId, prefs);
  return {
    preference,
    revealed: buildVoteReveal(store, pair, winner),
    abBySource,
    ...(abBySource.agreement && { agreement: abBySource.agreement }),
  };
}
