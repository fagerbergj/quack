import { randomUUID } from 'node:crypto';
import { Conflict, NotFound, UnprocessableEntity } from './app-validation.ts';
import { primaryModelKey } from './rates.ts';
import type { EvalStore } from './store.ts';
import type {
  AgentSubject,
  BaselineCellPlan,
  BaselineRefreshJob,
  BaselineRefreshMode,
  EvalRun,
  EvalSubject,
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
  listCandidateModelKeys: () => Promise<string[]>;
  startSuiteRun: (suite: Suite, subject: EvalSubject, name: string, datasetVersion: number) => EvalRun;
  subscribeRun: (runId: string, listener: (ev: RunEvent) => void) => () => void;
};

export type ParsedBaselineRefresh = {
  modelKeys?: string[];
  suiteIds?: string[];
  mode: BaselineRefreshMode;
  concurrency: number;
};

export function parseBaselineRefreshRequest(raw: Record<string, unknown>): ParsedBaselineRefresh {
  const mode = (raw.mode ?? 'stale_and_missing') as BaselineRefreshMode;
  if (!MODES.has(mode)) throw new UnprocessableEntity('mode must be "stale_and_missing" or "force_all"', 'validation');
  const concurrency = raw.concurrency === undefined ? 4 : Number(raw.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new UnprocessableEntity('concurrency must be an integer between 1 and 16', 'validation');
  }
  let modelKeys: string[] | undefined;
  if (raw.modelKeys !== undefined) {
    if (!Array.isArray(raw.modelKeys) || raw.modelKeys.length === 0 || raw.modelKeys.some((m) => typeof m !== 'string' || !m.trim())) {
      throw new UnprocessableEntity('modelKeys must be a non-empty array of strings', 'validation');
    }
    modelKeys = [...new Set((raw.modelKeys as string[]).map((m) => m.trim()))];
  }
  let suiteIds: string[] | undefined;
  if (raw.suiteIds !== undefined) {
    if (!Array.isArray(raw.suiteIds) || raw.suiteIds.length === 0 || raw.suiteIds.some((s) => typeof s !== 'string' || !s.trim())) {
      throw new UnprocessableEntity('suiteIds must be a non-empty array of strings', 'validation');
    }
    suiteIds = [...new Set((raw.suiteIds as string[]).map((s) => s.trim()))];
  }
  return { modelKeys, suiteIds, mode, concurrency };
}

function parseModelKeyRef(key: string): ModelRef {
  const i = key.indexOf('/');
  if (i > 0 && i < key.length - 1) return { provider: key.slice(0, i), modelId: key.slice(i + 1) };
  return { provider: 'local', modelId: key };
}

function subjectForBaselineCell(suite: Suite, modelKey: string, existingRuns: EvalRun[]): EvalSubject {
  const ref = parseModelKeyRef(modelKey);
  const sampleRun = existingRuns.find((r) => r.suiteId === suite.id || r.datasetId === suite.datasetId);
  if (suite.track === 'judge') {
    const prev = sampleRun?.subject.track === 'judge' ? (sampleRun.subject as JudgeSubject) : undefined;
    return {
      track: 'judge',
      artifactKind: prev?.artifactKind ?? 'research.report',
      ...(prev?.rubricName && { rubricName: prev.rubricName }),
      judgeModel: ref,
      decisionModel: null,
    };
  }
  const prev = sampleRun?.subject.track === 'agent' ? (sampleRun.subject as AgentSubject) : undefined;
  return {
    track: 'agent',
    agent: prev?.agent ?? suite.name.replace(/-core$/, ''),
    model: ref,
  };
}

function newestCompletedForCell(runs: EvalRun[], suite: Suite, modelKey: string): EvalRun | undefined {
  let best: EvalRun | undefined;
  for (const r of runs) {
    if (r.status !== 'completed') continue;
    if (r.track !== suite.track) continue;
    if (r.suiteId ? r.suiteId !== suite.id : r.datasetId !== suite.datasetId) continue;
    if (primaryModelKey(r.subject) !== modelKey) continue;
    if (!best || r.datasetVersion > best.datasetVersion || (r.datasetVersion === best.datasetVersion && r.createdAt > best.createdAt)) {
      best = r;
    }
  }
  return best;
}

function cloneBaselineJob(job: BaselineRefreshJob): BaselineRefreshJob {
  return {
    ...job,
    modelKeys: [...job.modelKeys],
    suiteIds: [...job.suiteIds],
    planned: [...job.planned],
    skipped: [...job.skipped],
    progress: { ...job.progress },
    spawnedRunIds: [...job.spawnedRunIds],
    spawnedMatrixIds: [...job.spawnedMatrixIds],
  };
}

/** Manages asynchronous suite-version baseline refresh jobs with live progress and cancellation. */
export function createBaselineRefreshManager(deps: BaselineRefreshDeps) {
  const { store, now } = deps;
  const jobs = new Map<string, BaselineRefreshJob>();
  const cancelledJobs = new Set<string>();
  const activeTasks = new Map<string, Promise<void>>();
  const activeUnsubscribers = new Map<string, Set<() => void>>();

  function pruneOld(): void {
    if (jobs.size <= MAX_JOBS) return;
    for (const [id, j] of jobs) {
      if (jobs.size <= MAX_JOBS) break;
      if (j.status !== 'queued' && j.status !== 'running') jobs.delete(id);
    }
  }

  function waitRunTerminal(jobId: string, runId: string): Promise<'completed' | 'failed' | 'cancelled'> {
    const cur = store.getRun(runId);
    if (cur && (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'cancelled')) {
      return Promise.resolve(cur.status);
    }
    return new Promise((resolve) => {
      const unsubs = activeUnsubscribers.get(jobId) ?? new Set<() => void>();
      activeUnsubscribers.set(jobId, unsubs);
      const off = deps.subscribeRun(runId, (ev) => {
        if (ev.type === 'run.completed' || ev.type === 'run.failed' || ev.type === 'run.cancelled') {
          off();
          unsubs.delete(off);
          resolve(ev.type === 'run.completed' ? 'completed' : ev.type === 'run.cancelled' ? 'cancelled' : 'failed');
        }
      });
      unsubs.add(off);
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
        if (mode === 'stale_and_missing' && freshness === 'current') {
          skipped.push({ modelKey, suiteId: suite.id, datasetId: suite.datasetId, latestDatasetVersion, evaluatedDatasetVersion, freshness, reason: 'already-current' });
        } else {
          const reason = mode === 'force_all' ? 'force-all' : freshness === 'missing' ? 'missing' : 'stale';
          planned.push({ modelKey, suiteId: suite.id, datasetId: suite.datasetId, latestDatasetVersion, evaluatedDatasetVersion, freshness, reason });
        }
      }
    }
    return { planned, skipped };
  }

  function spawnBaselineWorker(job: BaselineRefreshJob, suiteById: Map<string, Suite>, allRuns: EvalRun[]): Promise<void> {
    return (async () => {
      job.status = 'running';
      job.updatedAt = now().toISOString();
      let nextIdx = 0;
      const worker = async () => {
        while (nextIdx < job.planned.length && !cancelledJobs.has(job.jobId)) {
          const cell = job.planned[nextIdx++]!;
          const suite = suiteById.get(cell.suiteId)!;
          job.progress.pendingRuns = Math.max(0, job.progress.pendingRuns - 1);
          job.progress.runningRuns++;
          job.updatedAt = now().toISOString();
          try {
            const run = deps.startSuiteRun(suite, subjectForBaselineCell(suite, cell.modelKey, allRuns), `${suite.name} · ${cell.modelKey} (v${cell.latestDatasetVersion})`, cell.latestDatasetVersion);
            job.spawnedRunIds.push(run.id);
            const terminal = await waitRunTerminal(job.jobId, run.id);
            job.progress.runningRuns = Math.max(0, job.progress.runningRuns - 1);
            if (terminal === 'completed') job.progress.completedRuns++;
            else job.progress.failedRuns++;
          } catch (err) {
            job.progress.runningRuns = Math.max(0, job.progress.runningRuns - 1);
            job.progress.failedRuns++;
            job.error = err instanceof Error ? err.message : String(err);
          }
          job.updatedAt = now().toISOString();
        }
      };
      await Promise.all(Array.from({ length: Math.min(job.concurrency, job.planned.length) }, worker));
      const end = now().toISOString();
      job.status = cancelledJobs.has(job.jobId) ? 'cancelled' : job.progress.failedRuns > 0 && job.progress.completedRuns === 0 ? 'failed' : 'completed';
      job.completedAt = end;
      job.updatedAt = end;
      activeTasks.delete(job.jobId);
      activeUnsubscribers.delete(job.jobId);
      pruneOld();
    })();
  }

  async function start(req: ParsedBaselineRefresh): Promise<BaselineRefreshJob> {
    const suites = req.suiteIds
      ? req.suiteIds.map((id) => {
        const s = store.getSuite(id) ?? store.getSuiteByName(id);
        if (!s) throw new NotFound(`no such suite: ${id}`);
        return s;
      })
      : store.listSuites().filter((s) => (store.getDataset(s.datasetId)?.latestVersion ?? 0) >= 1);

    const allRuns = store.listRuns({ limit: 500 });
    let modelKeys = req.modelKeys ?? await deps.listCandidateModelKeys();
    if (!modelKeys.length) modelKeys = [...new Set(allRuns.map((r) => primaryModelKey(r.subject)))].sort();

    const { planned, skipped } = planBaselineCells(modelKeys, suites, allRuns, req.mode);
    const jobId = `base_${randomUUID().slice(0, 12)}`;
    const at = now().toISOString();
    const job: BaselineRefreshJob = {
      jobId, status: planned.length === 0 ? 'completed' : 'queued', mode: req.mode,
      modelKeys, suiteIds: suites.map((s) => s.id), plannedCount: planned.length, skippedCount: skipped.length,
      planned, skipped,
      progress: { totalRuns: planned.length, completedRuns: 0, failedRuns: 0, runningRuns: 0, pendingRuns: planned.length },
      spawnedRunIds: [], spawnedMatrixIds: [], concurrency: req.concurrency, error: null,
      createdAt: at, updatedAt: at, completedAt: planned.length === 0 ? at : null,
    };
    jobs.set(jobId, job);
    if (planned.length > 0) activeTasks.set(jobId, spawnBaselineWorker(job, new Map(suites.map((s) => [s.id, s])), allRuns));
    return cloneBaselineJob(job);
  }

  function get(jobId: string): BaselineRefreshJob | undefined {
    const j = jobs.get(jobId);
    return j ? cloneBaselineJob(j) : undefined;
  }

  function cancel(jobId: string): BaselineRefreshJob {
    const job = jobs.get(jobId);
    if (!job) throw new NotFound(`no such baseline refresh job: ${jobId}`);
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      throw new Conflict(`baseline refresh job ${jobId} is already in terminal state "${job.status}"`);
    }
    cancelledJobs.add(jobId);
    job.status = 'cancelled';
    const at = now().toISOString();
    job.completedAt = at;
    job.updatedAt = at;
    return cloneBaselineJob(job);
  }

  async function waitIdle(): Promise<void> {
    await Promise.allSettled(activeTasks.values());
  }

  async function stop(): Promise<void> {
    for (const id of jobs.keys()) cancelledJobs.add(id);
    for (const unsubs of activeUnsubscribers.values()) {
      for (const off of unsubs) off();
    }
    activeUnsubscribers.clear();
    await Promise.allSettled(activeTasks.values());
  }

  return { start, get, cancel, waitIdle, stop };
}
