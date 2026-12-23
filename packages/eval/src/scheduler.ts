import { summarizeRun } from './compare.ts';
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
  maxConcurrency: number;
  now?: () => Date;
  onRunComplete?: (run: EvalRun, trials: EvalTrial[]) => Promise<void> | void;
};

export type RunScheduler = ReturnType<typeof createScheduler>;

/** Durable in-process trial scheduler: resumes interrupted trials after restart, bounds concurrency, and emits SSE events. */
export function createScheduler(opts: SchedulerOptions) {
  const now = opts.now ?? (() => new Date());
  const listeners = new Map<string, Set<(e: RunEvent) => void>>();
  const active = new Map<string, { model: string; runId: string; ac: AbortController }>();
  let lastModel: string | undefined;
  let stopped = false;
  let drainPromise: Promise<void> | undefined;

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

  async function runOne(trial: EvalTrial, signal: AbortSignal) {
    const run = opts.store.getRun(trial.runId);
    if (!run || run.status === 'cancelled') return;
    const at = now().toISOString();
    if (run.status === 'queued') {
      opts.store.updateRun(run.id, { status: 'running', startedAt: at });
      emit({ type: 'run.started', runId: run.id, status: 'running', at });
    }
    opts.store.updateTrial(trial.id, { status: 'running', startedAt: at });
    emit({ type: 'trial.started', runId: run.id, trialId: trial.id, status: 'running', at });
    const evalCase = opts.store.getCaseByHash(trial.caseHash);
    try {
      if (!evalCase) throw new Error(`missing case ${trial.caseHash}`);
      const out = await opts.execute(run, trial, evalCase, signal);
      const current = opts.store.getRun(run.id);
      if (current?.status === 'cancelled') return;
      const doneAt = now().toISOString();
      const status = out.error ? 'failed' : 'completed';
      opts.store.updateTrial(trial.id, {
        status, sessionKey: out.sessionKey, delivered: out.delivered ?? [],
        verdict: out.verdict ?? null, assertions: out.assertions, passed: out.passed,
        metrics: out.metrics, error: out.error ?? null, finishedAt: doneAt,
      });
      emitTrialProgress(run.id, trial.id, status, doneAt);
    } catch (err) {
      if (opts.store.getRun(run.id)?.status === 'cancelled') return;
      const doneAt = now().toISOString();
      opts.store.updateTrial(trial.id, { status: 'failed', passed: false, error: (err as Error).message, finishedAt: doneAt });
      emitTrialProgress(run.id, trial.id, 'failed', doneAt);
    } finally {
      await finalizeIfDone(run.id);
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

  function pickForModel(model: string, runIds: string[], free: number): Array<{ trial: EvalTrial; model: string }> {
    return opts.store.nextQueuedTrials(free, runIds).map((trial) => ({ trial, model }));
  }

  function pickAffinityBatch(free: number): Array<{ trial: EvalTrial; model: string }> {
    const byModel = queuedRunsByModel();
    if (!byModel.size) return [];
    // Stay on the active model while in-flight, or keep draining the last hot model before swapping GPUs.
    if (active.size > 0) {
      const target = active.values().next().value!.model;
      return pickForModel(target, byModel.get(target) ?? [], free);
    }
    if (lastModel && byModel.has(lastModel)) {
      const hot = pickForModel(lastModel, byModel.get(lastModel)!, free);
      if (hot.length) return hot;
    }
    const first = opts.store.nextQueuedTrials(1)[0];
    if (!first) return [];
    const run = opts.store.getRun(first.runId);
    const model = run ? primaryModelKey(run.subject) : 'unknown';
    return pickForModel(model, byModel.get(model)!, free);
  }

  function pump(): Promise<void> {
    if (stopped) return Promise.resolve();
    const free = Math.max(0, opts.maxConcurrency - active.size);
    if (!free) return drainPromise ?? Promise.resolve();
    for (const { trial, model } of pickAffinityBatch(free)) {
      lastModel = model;
      const ac = new AbortController();
      active.set(trial.id, { model, runId: trial.runId, ac });
      const p = runOne(trial, ac.signal).finally(() => {
        active.delete(trial.id);
        if (!stopped) void pump();
      });
      drainPromise = Promise.all([drainPromise, p]).then(() => undefined);
    }
    return drainPromise ?? Promise.resolve();
  }

  return {
    start() {
      stopped = false;
      opts.store.resetInterrupted();
      void pump();
    },
    async stop() {
      stopped = true;
      await drainPromise;
    },
    kick: () => pump(),
    async waitIdle() {
      while (active.size > 0 || opts.store.nextQueuedTrials(1).length > 0) {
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
