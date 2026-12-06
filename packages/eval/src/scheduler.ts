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
      const all = opts.store.listTrials(run.id);
      const completed = all.filter((t) => t.status === 'completed' || t.status === 'failed').length;
      emit({ type: status === 'completed' ? 'trial.completed' : 'trial.failed', runId: run.id, trialId: trial.id, completed, total: all.length, status, at: doneAt });
    } catch (err) {
      if (opts.store.getRun(run.id)?.status === 'cancelled') return;
      const doneAt = now().toISOString();
      opts.store.updateTrial(trial.id, { status: 'failed', passed: false, error: (err as Error).message, finishedAt: doneAt });
      emit({ type: 'trial.failed', runId: run.id, trialId: trial.id, status: 'failed', at: doneAt });
    } finally {
      await finalizeIfDone(run.id);
    }
  }

  function pickAffinityBatch(free: number): Array<{ trial: EvalTrial; model: string }> {
    const candidates = opts.store.nextQueuedTrials(Math.max(free * 64, 1000)).filter((t) => !active.has(t.id));
    if (!candidates.length) return [];
    const seen = new Map<string, string>();
    const runModel = (runId: string) => {
      let m = seen.get(runId);
      if (m === undefined) {
        const r = opts.store.getRun(runId);
        m = r ? primaryModelKey(r.subject) : 'unknown';
        seen.set(runId, m);
      }
      return m;
    };
    // Stay on the active model while in-flight, or keep draining the last hot model across queued runs before swapping GPUs.
    const hotModel = lastModel && candidates.some((t) => runModel(t.runId) === lastModel) ? lastModel : undefined;
    const targetModel = active.size > 0 ? active.values().next().value!.model : (hotModel ?? runModel(candidates[0]!.runId));
    const out: Array<{ trial: EvalTrial; model: string }> = [];
    for (const trial of candidates) {
      if (out.length >= free) break;
      const model = runModel(trial.runId);
      if (model === targetModel) out.push({ trial, model });
    }
    return out;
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
    subscribe,
  };
}
