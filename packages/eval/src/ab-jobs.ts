import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { MutableModels, ThinkingLevel } from '@earendil-works/pi-ai';
import { runBlindAbJudge, type BlindAbRequest, type DecisionModelConfig } from './ab-judge.ts';
import { BadRequest, isModelRef, NotFound, requireString, type JsonBody } from './app-validation.ts';
import { modelKey } from './rates.ts';
import type { EvalStore } from './store.ts';
import type { AbJudgeJob, ModelRef } from './types.ts';

const AB_REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const AB_REASONING_SET = new Set<string>(AB_REASONING_LEVELS);
const MAX_STORED_JOBS = 200;

function parseAbDecisionModel(raw: unknown): DecisionModelConfig | null | undefined {
  if (raw === undefined || raw === null) return raw as null | undefined;
  if (!isModelRef(raw)) throw new BadRequest('decisionModel must have provider and modelId');
  const dm = raw as ModelRef & Record<string, unknown>;
  const act = dm.act === undefined ? undefined : Number(dm.act);
  if (act !== undefined && (!Number.isFinite(act) || act <= 0.5 || act > 1)) throw new BadRequest('decisionModel.act must be in (0.5, 1]');
  const maxInputTokens = dm.maxInputTokens === undefined ? undefined : Number(dm.maxInputTokens);
  if (maxInputTokens !== undefined && (!Number.isInteger(maxInputTokens) || maxInputTokens < 256)) throw new BadRequest('decisionModel.maxInputTokens must be an integer >= 256');
  return { provider: dm.provider, modelId: dm.modelId, ...(act !== undefined && { act }), ...(maxInputTokens !== undefined && { maxInputTokens }) };
}

function parseAbReasoning(raw: unknown): ThinkingLevel | 'off' | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !AB_REASONING_SET.has(raw)) {
    throw new BadRequest(`reasoning must be one of: ${AB_REASONING_LEVELS.join(', ')}`);
  }
  return raw as ThinkingLevel | 'off';
}

function parseAbConcurrency(raw: unknown, fallback?: number): number {
  const n = raw === undefined ? Math.min(8, Math.max(1, fallback ?? 2)) : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 8) throw new BadRequest('concurrency must be an integer between 1 and 8');
  return n;
}

export function isAsyncAbRequest(req: IncomingMessage, url: URL): boolean {
  if (url.searchParams.get('async') === 'true') return true;
  const prefer = req.headers.prefer;
  const raw = Array.isArray(prefer) ? prefer.join(',') : (prefer ?? '');
  return /\brespond-async\b/i.test(raw);
}

export function parseAbRequest(store: EvalStore, b: JsonBody, fallbackConcurrency?: number): BlindAbRequest {
  const leftId = requireString(b.leftRunId, 'leftRunId');
  const rightId = requireString(b.rightRunId, 'rightRunId');
  const left = store.getRun(leftId);
  const right = store.getRun(rightId);
  if (!left || !right) throw new NotFound('no such run');
  if (left.id === right.id) throw new BadRequest('leftRunId and rightRunId must be different runs');
  if (left.datasetId !== right.datasetId) throw new BadRequest('leftRunId and rightRunId must belong to the same dataset');
  if (!isModelRef(b.judgeModel)) throw new BadRequest('judgeModel must have provider and modelId');
  const maxCases = b.maxCases === undefined ? 100 : Number(b.maxCases);
  if (!Number.isInteger(maxCases) || maxCases < 1 || maxCases > 200) throw new BadRequest('maxCases must be an integer between 1 and 200');
  const caseIds = Array.isArray(b.caseIds) ? b.caseIds.filter((c): c is string => typeof c === 'string') : undefined;
  return {
    leftRunId: left.id,
    rightRunId: right.id,
    judgeModel: b.judgeModel as ModelRef,
    decisionModel: parseAbDecisionModel(b.decisionModel),
    reasoning: parseAbReasoning(b.reasoning),
    concurrency: parseAbConcurrency(b.concurrency, fallbackConcurrency),
    caseIds,
    maxCases,
  };
}

function judgeLabel(req: BlindAbRequest): string {
  const jm = modelKey(req.judgeModel.provider, req.judgeModel.modelId);
  return req.decisionModel ? `${modelKey(req.decisionModel.provider, req.decisionModel.modelId)} + ${jm}` : jm;
}

function cloneJob(job: AbJudgeJob): AbJudgeJob {
  return { ...job, progress: { ...job.progress } };
}

export type AbJobManagerDeps = {
  store: EvalStore;
  modelsOf: () => Promise<MutableModels>;
  sessionsDir?: string;
  readAbOutput?: (sessionKey: string) => Promise<string | undefined>;
  now: () => Date;
};

/** Manages background LLM blind A/B judging jobs for `Prefer: respond-async` / `?async=true`. */
export function createAbJobManager(deps: AbJobManagerDeps) {
  const jobs = new Map<string, AbJudgeJob>();
  const activeControllers = new Set<AbortController>();
  const activeTasks = new Map<string, Promise<void>>();

  function pruneFinished(): void {
    if (jobs.size <= MAX_STORED_JOBS) return;
    for (const [id, job] of jobs) {
      if (jobs.size <= MAX_STORED_JOBS) break;
      if (job.status !== 'running') jobs.delete(id);
    }
  }

  function startAsync(abReq: BlindAbRequest): AbJudgeJob {
    const id = `abjob_${randomUUID().slice(0, 12)}`;
    const job: AbJudgeJob = {
      id,
      status: 'running',
      leftRunId: abReq.leftRunId,
      rightRunId: abReq.rightRunId,
      judgeModel: judgeLabel(abReq),
      progress: { total: 0, completed: 0, evaluated: 0, skipped: 0, errors: 0 },
      createdAt: deps.now().toISOString(),
    };
    jobs.set(id, job);
    const ac = new AbortController();
    activeControllers.add(ac);
    const task = (async () => {
      try {
        const report = await runBlindAbJudge(abReq, {
          store: deps.store,
          models: await deps.modelsOf(),
          sessionsDir: deps.sessionsDir,
          readOutput: deps.readAbOutput,
          signal: ac.signal,
          onProgress: (p) => { job.progress = p; },
        });
        const total = report.evaluated + report.skipped + report.errors;
        job.progress = { total, completed: total, evaluated: report.evaluated, skipped: report.skipped, errors: report.errors };
        job.status = 'succeeded';
        job.result = report;
        job.finishedAt = deps.now().toISOString();
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.finishedAt = deps.now().toISOString();
      } finally {
        activeControllers.delete(ac);
        activeTasks.delete(id);
        pruneFinished();
      }
    })();
    activeTasks.set(id, task);
    return cloneJob(job);
  }

  function get(id: string): AbJudgeJob | undefined {
    const job = jobs.get(id);
    return job ? cloneJob(job) : undefined;
  }

  async function waitIdle(): Promise<void> {
    await Promise.allSettled(activeTasks.values());
  }

  async function stop(): Promise<void> {
    for (const ac of activeControllers) ac.abort();
    await Promise.allSettled(activeTasks.values());
  }

  return { startAsync, get, waitIdle, stop };
}
