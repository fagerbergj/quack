import { summarizeRun } from './compare.ts';
import type { TrialCapacity, TrialLease } from './capacity-lease.ts';
import { primaryModelKey } from './rates.ts';
import type { EvalStore } from './store.ts';
import type { EvalCase, EvalRun, EvalTrial, RunEvent } from './types.ts';

export type TrialExecutor = (run: EvalRun, trial: EvalTrial, evalCase: EvalCase, signal?: AbortSignal) => Promise<{
  sessionKey?: string;
  delivered?: unknown[];
  verdict?: unknown;
  assertions?: unknown;
  passed: boolean;
  metrics: EvalTrial['metrics'];
  error?: string;
}>;

export type SchedulerOptions = {
  store: EvalStore;
  execute: TrialExecutor;
  /** Fallback concurrency limit for models not governed by the capacity extension. */
  maxConcurrency: number;
  /** Optional bridge to the live capacity extension so evals share model/provider leases and limits with live sessions. */
  capacity?: TrialCapacity;
  now?: () => Date;
  onRunComplete?: (run: EvalRun, trials: EvalTrial[]) => Promise<void> | void;
};

export type RunScheduler = ReturnType<typeof createScheduler>;

/** Durable in-process trial scheduler: resumes interrupted trials after restart, bounds concurrency, and emits SSE events. */
export function createScheduler(opts: SchedulerOptions) {
  const now = opts.now ?? (() => new Date());
  const listeners = new Map<string, Set<(e: RunEvent) => void>>();
  const active = new Map<string, { model: string; runId: string; ac: AbortController; waitAc: AbortController }>();
  let lastModel: string | undefined;
  let stopped = false;
  let drainPromise: Promise<void> | undefined;
  let pumpPromise: Promise<void> | undefined;
  let pumpAgain = false;

  function emit(e: RunEvent) {
    for (const fn of listeners.get(e.runId) ?? []) fn(e);
    for (const fn of listeners.get('*') ?? []) fn(e);
  }

  function subscribe(runId: string, fn: (e: RunEvent) => void): () => void {
    const set = listeners.get(runId) ?? listeners.set(runId, new Set()).get(runId)!;
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size) listeners.delete(runId);
    };
  }

  async function finalizeIfDone(runId: string) {
    if (stopped) return;
    const run = opts.store.getRun(runId);
    if (!run || run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed') return;
    const trials = opts.store.listTrials(runId);
    if (trials.some((t) => t.status === 'queued' || t.status === 'running')) return;
    const summary = summarizeRun(run, trials);
    const status = summary.failedTrials === trials.length && trials.length > 0 ? 'failed' : 'completed';
    const finished = opts.store.updateRun(runId, { status, summary, finishedAt: now().toISOString() })!;
    emit({ type: status === 'completed' ? 'run.completed' : 'run.failed', runId, completed: summary.completedTrials, total: summary.totalTrials, status, at: now().toISOString() });
    await Promise.resolve(opts.onRunComplete?.(finished, trials)).catch((err) => console.error(`eval: post-run hook failed for ${runId}:`, err));
  }

  function emitTrialProgress(runId: string, trialId: string, status: 'completed' | 'failed', at: string) {
    const all = opts.store.listTrials(runId);
    const completed = all.filter((t) => t.status === 'completed').length;
    const failed = all.filter((t) => t.status === 'failed').length;
    const passed = all.filter((t) => t.status === 'completed' && t.passed === true).length;
    emit({ type: status === 'completed' ? 'trial.completed' : 'trial.failed', runId, trialId, completed: completed + failed, failed, passed, total: all.length, status, at });
  }

  async function acquireTrialLease(trialId: string, bucket: string | undefined, signal: AbortSignal): Promise<{ lease?: TrialLease; queueWaitMs: number } | undefined> {
    if (!bucket || !opts.capacity) return { queueWaitMs: 0 };
    const waitStart = +now();
    try {
      const lease = await opts.capacity.acquire(bucket, `eval:${trialId}`, signal);
      return { lease, queueWaitMs: Math.max(0, +now() - waitStart) };
    } catch {
      return undefined;
    }
  }

  async function executeStartedTrial(run: EvalRun, trial: EvalTrial, queueWaitMs: number, signal: AbortSignal) {
    const evalCase = opts.store.getCaseByHash(trial.caseHash);
    if (!evalCase) throw new Error(`missing case ${trial.caseHash}`);
    const out = await opts.execute(run, trial, evalCase, signal);
    if (stopped || opts.store.getRun(run.id)?.status === 'cancelled') return;
    const doneAt = now().toISOString();
    const status = out.error ? 'failed' : 'completed';
    const metrics = queueWaitMs > 0 ? { ...out.metrics, queueWaitMs: (out.metrics.queueWaitMs ?? 0) + queueWaitMs } : out.metrics;
    opts.store.updateTrial(trial.id, {
      status, sessionKey: out.sessionKey, delivered: out.delivered ?? [],
      verdict: out.verdict ?? null, assertions: out.assertions, passed: out.passed,
      metrics, error: out.error ?? null, finishedAt: doneAt,
    });
    emitTrialProgress(run.id, trial.id, status, doneAt);
  }

  async function runOne(trial: EvalTrial, bucket: string | undefined, ac: AbortController, waitAc: AbortController) {
    const acquired = await acquireTrialLease(trial.id, bucket, AbortSignal.any([ac.signal, waitAc.signal]));
    if (!acquired) return;
    const { lease, queueWaitMs } = acquired;
    let startedRunId: string | undefined;
    try {
      const run = opts.store.getRun(trial.runId);
      if (stopped || ac.signal.aborted || !run || run.status === 'cancelled') return;
      startedRunId = run.id;
      const at = now().toISOString();
      if (run.status === 'queued') {
        opts.store.updateRun(run.id, { status: 'running', startedAt: at });
        emit({ type: 'run.started', runId: run.id, status: 'running', at });
      }
      opts.store.updateTrial(trial.id, { status: 'running', startedAt: at });
      emit({ type: 'trial.started', runId: run.id, trialId: trial.id, status: 'running', at });
      await executeStartedTrial(run, trial, queueWaitMs, ac.signal);
    } catch (err) {
      if (stopped || opts.store.getRun(trial.runId)?.status === 'cancelled') return;
      const doneAt = now().toISOString();
      opts.store.updateTrial(trial.id, { status: 'failed', passed: false, error: (err as Error).message, finishedAt: doneAt });
      emitTrialProgress(trial.runId, trial.id, 'failed', doneAt);
    } finally {
      await lease?.release();
      if (startedRunId && !stopped) await finalizeIfDone(startedRunId);
    }
  }

  function queuedRunsByModel(): Map<string, string[]> {
    const runs = opts.store.listRunsByStatus(['queued', 'running']);
    const byModel = new Map<string, string[]>();
    for (const r of runs) {
      const m = primaryModelKey(r.subject);
      byModel.set(m, [...(byModel.get(m) ?? []), r.id]);
    }
    return byModel;
  }

  function nextUnclaimedTrials(runIds: string[], count: number): EvalTrial[] {
    if (!count || !runIds.length) return [];
    return opts.store.nextQueuedTrials(count + active.size, runIds).filter((t) => !active.has(t.id)).slice(0, count);
  }

  function selectAffinityModel(byModel: Map<string, string[]>): { model: string; runIds: string[] } | undefined {
    // Stay on the active model while in-flight, or keep draining the last hot model before swapping GPUs.
    if (active.size > 0) {
      const target = active.values().next().value!.model;
      return { model: target, runIds: byModel.get(target) ?? [] };
    }
    if (lastModel && byModel.has(lastModel) && nextUnclaimedTrials(byModel.get(lastModel)!, 1).length) {
      return { model: lastModel, runIds: byModel.get(lastModel)! };
    }
    const first = opts.store.nextQueuedTrials(1 + active.size).find((t) => !active.has(t.id));
    if (!first) return undefined;
    const run = opts.store.getRun(first.runId);
    const model = run ? primaryModelKey(run.subject) : 'unknown';
    return { model, runIds: byModel.get(model) ?? [] };
  }

  async function pumpOnce(): Promise<void> {
    if (stopped) return;
    const byModel = queuedRunsByModel();
    if (!byModel.size) return;
    const target = selectAffinityModel(byModel);
    if (!target || !target.runIds.length) return;
    const resolved = opts.capacity ? await opts.capacity.resolve(target.model) : {};
    if (stopped) return;
    const limit = resolved.limit && resolved.limit > 0 ? resolved.limit : opts.maxConcurrency;
    const free = Math.max(0, limit - active.size);
    if (!free) return;
    for (const trial of nextUnclaimedTrials(target.runIds, free)) {
      lastModel = target.model;
      const ac = new AbortController();
      const waitAc = new AbortController();
      active.set(trial.id, { model: target.model, runId: trial.runId, ac, waitAc });
      const p = runOne(trial, resolved.bucket, ac, waitAc).finally(() => {
        active.delete(trial.id);
        if (!stopped) void pump();
      });
      drainPromise = Promise.all([drainPromise, p]).then(() => undefined);
    }
  }

  function pump(): Promise<void> {
    if (stopped) return drainPromise ?? Promise.resolve();
    if (pumpPromise) {
      pumpAgain = true;
      return pumpPromise;
    }
    pumpPromise = (async () => {
      do {
        pumpAgain = false;
        await pumpOnce();
      } while (pumpAgain && !stopped);
    })().finally(() => {
      pumpPromise = undefined;
    });
    return pumpPromise;
  }

  return {
    start() {
      stopped = false;
      opts.store.resetInterrupted();
      void pump();
    },
    async stop() {
      stopped = true;
      for (const entry of active.values()) {
        entry.waitAc.abort();
        entry.ac.abort(new Error('scheduler stopped'));
      }
      await pumpPromise;
      await drainPromise;
    },
    kick: () => pump(),
    async waitIdle() {
      while (active.size > 0 || pumpPromise || opts.store.nextQueuedTrials(1).length > 0) {
        await pump();
        if (drainPromise) await drainPromise;
      }
    },
    cancel(runId: string) {
      const r = opts.store.cancelRun(runId);
      for (const entry of active.values()) if (entry.runId === runId) entry.ac.abort();
      if (r) emit({ type: 'run.cancelled', runId, status: 'cancelled', at: now().toISOString() });
      return r;
    },
    abortRuns(runIds: string[]) {
      const set = new Set(runIds);
      for (const entry of active.values()) if (set.has(entry.runId)) entry.ac.abort();
      const at = now().toISOString();
      for (const runId of runIds) emit({ type: 'run.cancelled', runId, status: 'cancelled', at });
    },
    subscribe,
  };
}
