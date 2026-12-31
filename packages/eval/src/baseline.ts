import { randomUUID } from 'node:crypto';
import { conflict, createAsyncJobManager, mapLimit, notFound, parseModelRef, unprocessable } from '@quack/sdk';
import { primaryModelKey } from './rates.ts';
import type { EvalStore } from './store.ts';
import type {
  AgentSubject,
  BaselineCellPlan,
  BaselineRefreshJob,
  BaselineRefreshMode,
  EvalRun,
  EvalSubject,
  EvalTrack,
  Freshness,
  JudgeSubject,
  ModelRef,
  RunEvent,
  Suite,
} from './types.ts';

const MODES = new Set<BaselineRefreshMode>(['stale_and_missing', 'force_all']);
const MAX_JOBS = 100;

export type BaselineRefreshDeps = {
  store: EvalStore;
  now: () => Date;
  listCandidateModelKeys: (track?: EvalTrack) => Promise<string[]>;
  startSuiteRun: (suite: Suite, subject: EvalSubject, name: string, datasetVersion: number) => EvalRun;
  subscribeRun: (runId: string, listener: (ev: RunEvent) => void) => () => void;
  cancelRun: (runId: string) => unknown;
};

export type ParsedBaselineRefresh = {
  modelKeys?: string[];
  suiteIds?: string[];
  track?: EvalTrack;
  mode: BaselineRefreshMode;
  concurrency: number;
};

function parseNonEmptyStrings(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((m) => typeof m !== 'string' || !m.trim())) {
    throw unprocessable(`${field} must be a non-empty array of strings`, 'validation');
  }
  return [...new Set((raw as string[]).map((m) => m.trim()))];
}

export function parseBaselineRefreshRequest(raw: Record<string, unknown>): ParsedBaselineRefresh {
  const mode = (raw.mode ?? 'stale_and_missing') as BaselineRefreshMode;
  if (!MODES.has(mode)) throw unprocessable('mode must be "stale_and_missing" or "force_all"', 'validation');
  const concurrency = raw.concurrency === undefined ? 4 : Number(raw.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw unprocessable('concurrency must be an integer between 1 and 16', 'validation');
  }
  let track: EvalTrack | undefined;
  if (raw.track !== undefined) {
    if (raw.track !== 'agent' && raw.track !== 'judge') throw unprocessable('track must be "agent" or "judge"', 'validation');
    track = raw.track;
  }
  return {
    modelKeys: parseNonEmptyStrings(raw.modelKeys, 'modelKeys'),
    suiteIds: parseNonEmptyStrings(raw.suiteIds, 'suiteIds'),
    ...(track && { track }),
    mode,
    concurrency,
  };
}

const parseModelKeyRef = (key: string): ModelRef => parseModelRef(key) ?? { provider: 'local', modelId: key };

function subjectForBaselineCell(suite: Suite, modelKey: string, existingRuns: EvalRun[]): EvalSubject {
  const ref = parseModelKeyRef(modelKey);
  const sampleRun = existingRuns.find((r) => r.suiteId === suite.id || r.datasetId === suite.datasetId);
  if (suite.track === 'judge') {
    const prev = sampleRun?.subject.track === 'judge' ? (sampleRun.subject as JudgeSubject) : undefined;
    return {
      track: 'judge', artifactKind: prev?.artifactKind ?? 'research.report',
      ...(prev?.rubricName && { rubricName: prev.rubricName }), judgeModel: ref, decisionModel: null,
    };
  }
  const prev = sampleRun?.subject.track === 'agent' ? (sampleRun.subject as AgentSubject) : undefined;
  return { track: 'agent', agent: prev?.agent ?? suite.name.replace(/-core$/, ''), model: ref };
}

function newestCompletedForCell(runs: EvalRun[], suite: Suite, modelKey: string): EvalRun | undefined {
  let best: EvalRun | undefined;
  for (const r of runs) {
    if (r.status !== 'completed' || r.track !== suite.track) continue;
    if (r.suiteId ? r.suiteId !== suite.id : r.datasetId !== suite.datasetId) continue;
    if (primaryModelKey(r.subject) !== modelKey) continue;
    if (!best || r.datasetVersion > best.datasetVersion || (r.datasetVersion === best.datasetVersion && r.createdAt > best.createdAt)) best = r;
  }
  return best;
}

const cloneBaselineJob = (job: BaselineRefreshJob): BaselineRefreshJob => ({
  ...job,
  modelKeys: [...job.modelKeys], suiteIds: [...job.suiteIds],
  planned: [...job.planned], skipped: [...job.skipped],
  progress: { ...job.progress },
  spawnedRunIds: [...job.spawnedRunIds], spawnedMatrixIds: [...job.spawnedMatrixIds],
});

/** Manages asynchronous suite-version baseline refresh jobs with live progress and cancellation. */
export function createBaselineRefreshManager(deps: BaselineRefreshDeps) {
  const { store, now } = deps;
  const cancelledJobs = new Set<string>();
  const mgr = createAsyncJobManager<{ id: string; job: BaselineRefreshJob }>({
    maxJobs: MAX_JOBS,
    isRunning: (e) => e.job.status === 'queued' || e.job.status === 'running',
  });

  function waitRunTerminal(runId: string, signal: AbortSignal): Promise<'completed' | 'failed' | 'cancelled'> {
    const cur = store.getRun(runId);
    if (cur && (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'cancelled')) return Promise.resolve(cur.status);
    if (signal.aborted) return Promise.resolve('cancelled');
    return new Promise((resolve) => {
      const done = (status: 'completed' | 'failed' | 'cancelled') => {
        off();
        signal.removeEventListener('abort', onAbort);
        resolve(status);
      };
      const onAbort = () => done('cancelled');
      const off = deps.subscribeRun(runId, (ev) => {
        if (ev.type === 'run.completed') done('completed');
        else if (ev.type === 'run.cancelled') done('cancelled');
        else if (ev.type === 'run.failed') done('failed');
      });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function planBaselineCells(modelKeys: string[], suites: Suite[], allRuns: EvalRun[], mode: BaselineRefreshMode) {
    const planned: BaselineCellPlan[] = [];
    const skipped: BaselineCellPlan[] = [];
    for (const modelKey of modelKeys) {
      for (const suite of suites) {
        const ds = store.getDataset(suite.datasetId);
        const latestDatasetVersion = Math.max(1, ds?.latestVersion ?? (typeof suite.datasetVersion === 'number' ? suite.datasetVersion : 1));
        const newest = newestCompletedForCell(allRuns, suite, modelKey);
        const evaluatedDatasetVersion = newest ? Math.max(1, newest.datasetVersion) : null;
        const freshness: Freshness = evaluatedDatasetVersion === null ? 'missing' : evaluatedDatasetVersion >= latestDatasetVersion ? 'current' : 'stale';
        const base = { modelKey, suiteId: suite.id, datasetId: suite.datasetId, latestDatasetVersion, evaluatedDatasetVersion, freshness };
        if (mode === 'stale_and_missing' && freshness === 'current') skipped.push({ ...base, reason: 'already-current' });
        else planned.push({ ...base, reason: mode === 'force_all' ? 'force-all' : freshness === 'missing' ? 'missing' : 'stale' });
      }
    }
    return { planned, skipped };
  }

  async function runBaselineWorker(job: BaselineRefreshJob, suiteById: Map<string, Suite>, allRuns: EvalRun[], signal: AbortSignal): Promise<void> {
    const isCancelled = () => signal.aborted || cancelledJobs.has(job.jobId);
    if (!isCancelled()) {
      job.status = 'running';
      job.updatedAt = now().toISOString();
    }
    await mapLimit(job.planned, job.concurrency, async (cell) => {
      if (isCancelled()) return;
      const suite = suiteById.get(cell.suiteId)!;
      job.progress.pendingRuns = Math.max(0, job.progress.pendingRuns - 1);
      job.progress.runningRuns++;
      job.updatedAt = now().toISOString();
      try {
        const run = deps.startSuiteRun(suite, subjectForBaselineCell(suite, cell.modelKey, allRuns), `${suite.name} · ${cell.modelKey} (v${cell.latestDatasetVersion})`, cell.latestDatasetVersion);
        job.spawnedRunIds.push(run.id);
        if (isCancelled()) { deps.cancelRun(run.id); return; }
        const terminal = await waitRunTerminal(run.id, signal);
        if (isCancelled()) return;
        if (terminal === 'completed') job.progress.completedRuns++;
        else job.progress.failedRuns++;
      } catch (err) {
        if (isCancelled()) return;
        job.progress.failedRuns++;
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        job.progress.runningRuns = Math.max(0, job.progress.runningRuns - 1);
        if (!isCancelled()) job.updatedAt = now().toISOString();
      }
    });
    if (cancelledJobs.has(job.jobId)) return;
    const end = now().toISOString();
    job.status = signal.aborted ? 'cancelled' : job.progress.failedRuns > 0 && job.progress.completedRuns === 0 ? 'failed' : 'completed';
    job.completedAt = end;
    job.updatedAt = end;
  }

  async function start(req: ParsedBaselineRefresh): Promise<BaselineRefreshJob> {
    const suites = req.suiteIds
      ? req.suiteIds.map((id) => {
        const s = store.getSuite(id) ?? store.getSuiteByName(id);
        if (!s) throw notFound(`no such suite: ${id}`);
        return s;
      })
      : store.listSuites().filter((s) => (!req.track || s.track === req.track) && (store.getDataset(s.datasetId)?.latestVersion ?? 0) >= 1);

    const allRuns = store.listRuns({ limit: 500 });
    let modelKeys = req.modelKeys ?? await deps.listCandidateModelKeys(req.track);
    if (!modelKeys.length) {
      const pool = req.track ? allRuns.filter((r) => r.track === req.track) : allRuns;
      modelKeys = [...new Set(pool.map((r) => primaryModelKey(r.subject)))].sort();
    }

    const { planned, skipped } = planBaselineCells(modelKeys, suites, allRuns, req.mode);
    const jobId = `base_${randomUUID().slice(0, 12)}`;
    const at = now().toISOString();
    const jobTrack = req.track ?? (suites.length > 0 && suites.every((s) => s.track === suites[0]!.track) ? suites[0]!.track : undefined);
    const job: BaselineRefreshJob = {
      jobId, status: planned.length === 0 ? 'completed' : 'queued', mode: req.mode, ...(jobTrack && { track: jobTrack }),
      modelKeys, suiteIds: suites.map((s) => s.id), plannedCount: planned.length, skippedCount: skipped.length,
      planned, skipped,
      progress: { totalRuns: planned.length, completedRuns: 0, failedRuns: 0, runningRuns: 0, pendingRuns: planned.length },
      spawnedRunIds: [], spawnedMatrixIds: [], concurrency: req.concurrency, error: null,
      createdAt: at, updatedAt: at, completedAt: planned.length === 0 ? at : null,
    };
    if (planned.length > 0) mgr.track({ id: jobId, job }, (signal) => runBaselineWorker(job, new Map(suites.map((s) => [s.id, s])), allRuns, signal));
    else mgr.jobs.set(jobId, { id: jobId, job });
    return cloneBaselineJob(job);
  }

  function cancel(jobId: string): BaselineRefreshJob {
    const job = mgr.get(jobId)?.job;
    if (!job) throw notFound(`no such baseline refresh job: ${jobId}`);
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      throw conflict(`baseline refresh job ${jobId} is already in terminal state "${job.status}"`);
    }
    cancelledJobs.add(jobId);
    mgr.abort(jobId);
    const at = now().toISOString();
    Object.assign(job, { status: 'cancelled', completedAt: at, updatedAt: at });
    for (const runId of job.spawnedRunIds) deps.cancelRun(runId);
    return cloneBaselineJob(job);
  }

  const list = (): BaselineRefreshJob[] =>
    [...mgr.jobs.values()]
      .map((e) => cloneBaselineJob(e.job))
      .sort((a, b) => {
        const activeDiff = Number(b.status === 'queued' || b.status === 'running') - Number(a.status === 'queued' || a.status === 'running');
        return activeDiff !== 0 ? activeDiff : b.createdAt.localeCompare(a.createdAt);
      });

  return {
    start, cancel, list,
    get: (jobId: string) => { const e = mgr.get(jobId); return e ? cloneBaselineJob(e.job) : undefined; },
    waitIdle: mgr.waitIdle,
    stop: async () => { for (const id of mgr.jobs.keys()) cancelledJobs.add(id); await mgr.stop(); },
  };
}
