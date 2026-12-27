import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Message, MutableModels } from '@earendil-works/pi-ai';
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { DEFAULT_COMPACTION_POLICY, defineDoc, LiveDoc, type Conversation, type EntryId, type Harness, type SetTimer } from '@earendil-works/pi-durable';
import { unrefTimer } from './lifecycle-sender.ts';

const ctx = BACKGROUND_CONTEXT;

/** Per-agent idle compaction policy: threshold is a fraction of the model's contextWindow in (0, 1). */
export type IdleCompactionConfig = { enabled: boolean; threshold?: number };
export type CompactionConfig = { idle?: IdleCompactionConfig };
export const DEFAULT_IDLE_COMPACT_THRESHOLD = 0.4;
export const IDLE_COMPACT_MS = 60 * 60_000;

type IdleCompactState = { lastActivityAt?: number; attemptedTail?: EntryId };
const IdleCompactDoc = defineDoc<IdleCompactState>({
  kind: 'quack.idle-compact', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({}), checkpointWhen: () => false,
});

/** Derives concrete token budgets from the model registry's contextWindow; undefined when idle compaction is off. */
export function idleCompactionBudget(compaction: CompactionConfig | undefined, contextWindow: number | undefined): { thresholdTokens: number; keepRecentTokens: number } | undefined {
  const idle = compaction?.idle;
  if (!idle?.enabled || !contextWindow || contextWindow <= 0) return undefined;
  const thresholdTokens = Math.max(1, Math.round(contextWindow * (idle.threshold ?? DEFAULT_IDLE_COMPACT_THRESHOLD)));
  return { thresholdTokens, keepRecentTokens: Math.min(DEFAULT_COMPACTION_POLICY.keepRecentTokens, Math.max(1, Math.floor(thresholdTokens / 2))) };
}

function latestMessageTimestamp(messages: readonly Message[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const ts = messages[i]?.timestamp;
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) return ts;
  }
  return undefined;
}

export type IdleCompactor = { recordActivity(): Promise<void>; check(): void; wakeAt(): number | undefined; stop(): void };

/** Schedules one pi-durable compaction after `idleMs` of inactivity whenever active context exceeds `threshold * contextWindow`. */
export function createIdleCompactor(opts: { harness: Harness; root: Conversation; models: MutableModels; compaction?: CompactionConfig; now?: () => number; setTimer?: SetTimer; idleMs?: number }): IdleCompactor {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? unrefTimer;
  const idleMs = opts.idleMs ?? IDLE_COMPACT_MS;
  let closed = false;
  let scheduledAt: number | undefined;
  let cancelTimer: (() => void) | undefined;
  let running = false;
  let dirty = false;

  const clearTimer = () => { cancelTimer?.(); cancelTimer = undefined; };
  const reset = () => { clearTimer(); scheduledAt = undefined; };

  async function evaluate(): Promise<void> {
    if (closed) return;
    const agent = await opts.root.agent(ctx);
    const budget = idleCompactionBudget(opts.compaction, agent.model && opts.models.getModel(agent.model.provider, agent.model.modelId)?.contextWindow);
    if (!budget) return reset();
    const live = await opts.harness.snapshot(LiveDoc, opts.root.id, ctx);
    if (live?.run || live?.compactions?.length) return reset();
    const [view, state] = await Promise.all([opts.root.context(ctx), opts.harness.snapshot(IdleCompactDoc, opts.root.id, ctx)]);
    const tailId = view.entries.at(-1)?.id;
    if (!tailId || tailId === state?.attemptedTail || view.entries.length < 2 || estimateContextTokens(view.messages).tokens < budget.thresholdTokens) return reset();
    const dueAt = (state?.lastActivityAt ?? latestMessageTimestamp(view.messages) ?? now()) + idleMs;
    if (now() < dueAt) {
      scheduledAt = dueAt;
      clearTimer();
      cancelTimer = setTimer(() => { cancelTimer = undefined; check(); }, dueAt - now(), { background: true });
      return;
    }
    reset();
    await opts.root.commit(async (tx) => { (await tx.doc(IdleCompactDoc, opts.root.id)).attemptedTail = tailId; }, ctx);
    const taskId = await opts.root.compact(undefined, ctx);
    void opts.harness.waitForTask(taskId, ctx).then(() => check(), () => undefined);
  }

  async function drain(): Promise<void> {
    if (running) { dirty = true; return; }
    running = true;
    try { do { dirty = false; await evaluate(); } while (dirty && !closed); } catch { /* transient error */ } finally { running = false; }
  }
  const check = () => { if (!closed) void drain(); };

  return {
    async recordActivity() { if (!closed) await opts.root.commit(async (tx) => { (await tx.doc(IdleCompactDoc, opts.root.id)).lastActivityAt = now(); }, ctx); },
    check,
    wakeAt: () => scheduledAt,
    stop() { closed = true; reset(); },
  };
}
