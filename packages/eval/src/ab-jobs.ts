import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { MutableModels, ThinkingLevel } from '@earendil-works/pi-ai';
import { runBlindAbJudge, type BlindAbRequest, type DecisionModelConfig } from './ab-judge.ts';
import { BadRequest, isModelRef, NotFound, requireString, UnprocessableEntity, type JsonBody } from './app-validation.ts';
import { modelKey } from './rates.ts';
import type { EvalStore } from './store.ts';
import { compileTasteGuidance } from './taste-profile.ts';
import type { ABBatchReport, AbJudgeJob, AbJudgeRunReport, ABVerdict, EvaluationMode, JudgeRef, Modality, ModelRef, TasteProfileRef, VisualEvaluationRequest } from './types.ts';
import type { VisualRenderer } from './visual-render.ts';

const AB_REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const AB_REASONING_SET = new Set<string>(AB_REASONING_LEVELS);
const EVAL_MODES = new Set<EvaluationMode>(['auto', 'text', 'visual']);
const MODALITIES = new Set<Modality>(['ui', 'prose', 'code', 'analysis']);
const MAX_STORED_JOBS = 200;

function isJudgeRef(raw: unknown): raw is JudgeRef {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (r.kind === 'llm' || r.kind === 'classifier') && typeof r.modelId === 'string' && r.modelId.trim().length > 0;
}

function parseOptionalNum(raw: unknown, pred: (n: number) => boolean, msg: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!pred(n)) throw new BadRequest(msg);
  return n;
}

function parseDecisionModel(raw: unknown): DecisionModelConfig | JudgeRef | null | undefined {
  if (raw === undefined || raw === null) return raw as null | undefined;
  if (isJudgeRef(raw)) return { kind: raw.kind, modelId: raw.modelId.trim() };
  if (!isModelRef(raw)) throw new BadRequest('decisionModel must have provider and modelId, or kind and modelId');
  const dm = raw as ModelRef & Record<string, unknown>;
  const act = parseOptionalNum(dm.act, (n) => Number.isFinite(n) && n > 0.5 && n <= 1, 'decisionModel.act must be in (0.5, 1]');
  const maxInputTokens = parseOptionalNum(dm.maxInputTokens, (n) => Number.isInteger(n) && n >= 256, 'decisionModel.maxInputTokens must be an integer >= 256');
  return { provider: dm.provider, modelId: dm.modelId, ...(act !== undefined && { act }), ...(maxInputTokens !== undefined && { maxInputTokens }) };
}

function parseOptionalModalities(raw: unknown): Modality[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((m) => typeof m !== 'string' || !MODALITIES.has(m as Modality))) {
    throw new UnprocessableEntity('tasteProfile.modalities must contain valid modalities', 'validation');
  }
  return raw as Modality[];
}

function parseTasteScope(t: Record<string, unknown>): { scope: 'global' | 'suite'; suiteId: string | null } {
  if (t.scope !== 'global' && t.scope !== 'suite') throw new UnprocessableEntity('tasteProfile.scope must be "global" or "suite"', 'validation');
  const suiteId = typeof t.suiteId === 'string' ? t.suiteId.trim() : '';
  if (t.scope === 'suite' && !suiteId) throw new UnprocessableEntity('tasteProfile.suiteId is required when scope is "suite"', 'validation');
  return { scope: t.scope, suiteId: suiteId || null };
}

function parseTasteProfileRef(raw: unknown): TasteProfileRef | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new UnprocessableEntity('tasteProfile must be an object', 'validation');
  const t = raw as Record<string, unknown>;
  const { scope, suiteId } = parseTasteScope(t);
  const version = parseOptionalPositiveInt(t.version, 'tasteProfile.version');
  const modalities = parseOptionalModalities(t.modalities);
  return { scope, suiteId, version, ...(modalities && { modalities }) };
}

function parseOptionalPositiveInt(raw: unknown, label: string): number | null {
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new UnprocessableEntity(`${label} must be a positive integer`, 'validation');
  return n;
}

function parseVisual(raw: unknown): VisualEvaluationRequest | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new UnprocessableEntity('visual must be an object', 'validation');
  const v = raw as Record<string, unknown>;
  const viewports = v.viewports === undefined ? undefined : (Array.isArray(v.viewports) && v.viewports.every((x) => x === 'desktop' || x === 'mobile') ? (v.viewports as Array<'desktop' | 'mobile'>) : (() => { throw new UnprocessableEntity('visual.viewports must be desktop/mobile', 'validation'); })());
  const colorSchemes = v.colorSchemes === undefined ? undefined : (Array.isArray(v.colorSchemes) && v.colorSchemes.every((x) => x === 'light' || x === 'dark') ? (v.colorSchemes as Array<'light' | 'dark'>) : (() => { throw new UnprocessableEntity('visual.colorSchemes must be light/dark', 'validation'); })());
  const requireVision = v.requireVision === undefined ? undefined : Boolean(v.requireVision);
  return { ...(viewports && { viewports }), ...(colorSchemes && { colorSchemes }), ...(requireVision !== undefined && { requireVision }) };
}

function parseAbReasoning(raw: unknown): ThinkingLevel | 'off' | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !AB_REASONING_SET.has(raw)) {
    throw new BadRequest(`reasoning must be one of: ${AB_REASONING_LEVELS.join(', ')}`);
  }
  return raw as ThinkingLevel | 'off';
}

function parseAbConcurrency(raw: unknown, fallback?: number, isV2 = false): number {
  const max = isV2 ? 16 : 8;
  const n = raw === undefined ? Math.min(max, Math.max(1, fallback ?? (isV2 ? 4 : 2))) : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new BadRequest(`concurrency must be an integer between 1 and ${max}`);
  return n;
}

export function isAsyncAbRequest(req: IncomingMessage, url: URL, body?: JsonBody): boolean {
  if (url.searchParams.get('async') === 'true') return true;
  if (body?.async === true) return true;
  if (body?.judge && Array.isArray(body.caseIds) && body.caseIds.length > 0) return true;
  const prefer = req.headers.prefer;
  const raw = Array.isArray(prefer) ? prefer.join(',') : (prefer ?? '');
  return /\brespond-async\b/i.test(raw);
}

function parseAbRunsAndJudge(store: EvalStore, b: JsonBody) {
  const v2Contract = Boolean(b.judge);
  const left = store.getRun(requireString(b.leftRunId, 'leftRunId'));
  const right = store.getRun(requireString(b.rightRunId, 'rightRunId'));
  if (!left || !right) throw new NotFound('no such run');
  if (left.id === right.id) throw new BadRequest('leftRunId and rightRunId must be different runs');
  if (left.datasetId !== right.datasetId) throw new BadRequest('leftRunId and rightRunId must belong to the same dataset');
  if (!v2Contract && !isModelRef(b.judgeModel)) throw new BadRequest('judgeModel must have provider and modelId');
  if (v2Contract && !isJudgeRef(b.judge)) throw new UnprocessableEntity('judge must have kind ("llm" | "classifier") and non-empty modelId', 'validation');
  return { left, right, v2Contract };
}

function parseUnitInterval(raw: unknown, label: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new UnprocessableEntity(`${label} must be in [0, 1]`, 'validation');
  return n;
}

function parseAbThresholds(b: JsonBody) {
  const evaluationMode = (b.evaluationMode ?? 'auto') as EvaluationMode;
  if (!EVAL_MODES.has(evaluationMode)) throw new UnprocessableEntity('evaluationMode must be auto, text, or visual', 'validation');
  const maxCases = b.maxCases === undefined ? 100 : Number(b.maxCases);
  if (!Number.isInteger(maxCases) || maxCases < 1 || maxCases > 200) throw new BadRequest('maxCases must be an integer between 1 and 200');
  const decisionConfidenceThreshold = parseUnitInterval(b.decisionConfidenceThreshold, 'decisionConfidenceThreshold');
  const maxInputTokens = parseOptionalPositiveInt(b.maxInputTokens, 'maxInputTokens');
  return { evaluationMode, maxCases, decisionConfidenceThreshold, maxInputTokens };
}

export function parseAbRequest(store: EvalStore, b: JsonBody, fallbackConcurrency?: number): BlindAbRequest {
  const { left, right, v2Contract } = parseAbRunsAndJudge(store, b);
  const { evaluationMode, maxCases, decisionConfidenceThreshold, maxInputTokens } = parseAbThresholds(b);
  const caseIds = Array.isArray(b.caseIds) ? b.caseIds.filter((c): c is string => typeof c === 'string') : undefined;
  const caseId = typeof b.caseId === 'string' && b.caseId.trim() ? b.caseId.trim() : undefined;
  return {
    leftRunId: left.id, rightRunId: right.id,
    judgeModel: isModelRef(b.judgeModel) ? (b.judgeModel as ModelRef) : undefined,
    judge: v2Contract ? (b.judge as JudgeRef) : undefined,
    decisionModel: parseDecisionModel(b.decisionModel),
    decisionConfidenceThreshold,
    reasoning: parseAbReasoning(b.reasoning),
    concurrency: parseAbConcurrency(b.concurrency, fallbackConcurrency, v2Contract),
    caseId, caseIds, maxCases,
    positionSwap: b.positionSwap === undefined ? true : Boolean(b.positionSwap),
    tasteProfile: parseTasteProfileRef(b.tasteProfile),
    evaluationMode,
    visual: parseVisual(b.visual),
    maxInputTokens,
    v2Contract,
  };
}

function judgeLabel(req: BlindAbRequest): string {
  const jm = req.judge ? req.judge.modelId : modelKey(req.judgeModel!.provider, req.judgeModel!.modelId);
  if (!req.decisionModel) return jm;
  const dm = 'provider' in req.decisionModel ? modelKey(req.decisionModel.provider, req.decisionModel.modelId) : req.decisionModel.modelId;
  return `${dm} + ${jm}`;
}

function batchReportOf(report: AbJudgeRunReport): ABBatchReport {
  const verdicts = report.cases.map((c) => c.verdict).filter((v): v is ABVerdict => Boolean(v));
  const scores = verdicts.map((v) => v.score);
  const meanScore = scores.length ? Math.round((scores.reduce((s, n) => s + n, 0) / scores.length) * 10_000) / 10_000 : null;
  return {
    total: report.evaluated + report.skipped + report.errors,
    evaluated: report.evaluated,
    skipped: report.skipped,
    errors: report.errors,
    winsA: report.winsLeft,
    winsB: report.winsRight,
    ties: report.ties,
    meanScore,
    verdictIds: verdicts.map((v) => v.id),
  };
}

function cloneJob(job: AbJudgeJob): AbJudgeJob {
  return { ...job, progress: { ...job.progress }, verdicts: [...job.verdicts] };
}

export type AbJobManagerDeps = {
  store: EvalStore;
  modelsOf: () => Promise<MutableModels>;
  sessionsDir?: string;
  readAbOutput?: (sessionKey: string) => Promise<string | undefined>;
  renderVisual?: VisualRenderer;
  now: () => Date;
};

/** Manages background blind A/B judging jobs (single-case and batch, with pinned Taste Profile versions). */
export function createAbJobManager(deps: AbJobManagerDeps) {
  const jobs = new Map<string, AbJudgeJob>();
  const activeControllers = new Set<AbortController>();
  const activeTasks = new Map<string, Promise<void>>();

  function pruneFinished(): void {
    if (jobs.size <= MAX_STORED_JOBS) return;
    for (const [id, job] of jobs) {
      if (jobs.size <= MAX_STORED_JOBS) break;
      if (job.status !== 'running' && job.status !== 'queued') jobs.delete(id);
    }
  }

  function startAsync(abReq: BlindAbRequest): AbJudgeJob {
    // Pin Taste Profile version at job start so mid-job refreshes never drift the run.
    let pinned: AbJudgeJob['tasteProfilePinned'] = null;
    let effectiveReq = abReq;
    if (abReq.tasteProfile) {
      const compiled = compileTasteGuidance(deps.store, abReq.tasteProfile);
      pinned = { version: compiled.version, scope: compiled.scope, resolver: compiled.resolver };
      effectiveReq = { ...abReq, tasteProfile: { ...abReq.tasteProfile, scope: compiled.scope, version: compiled.version } };
    }
    const id = `abjob_${randomUUID().slice(0, 12)}`;
    const at = deps.now().toISOString();
    const isBatch = Boolean(abReq.caseIds?.length);
    const job: AbJudgeJob = {
      id, jobId: id, status: 'running', leftRunId: abReq.leftRunId, rightRunId: abReq.rightRunId,
      judgeModel: judgeLabel(abReq),
      progress: { total: abReq.caseIds?.length ?? (abReq.caseId ? 1 : 0), completed: 0, evaluated: 0, skipped: 0, errors: 0 },
      verdict: null, verdicts: [], report: null, tasteProfilePinned: pinned, error: null,
      createdAt: at, updatedAt: at,
    };
    jobs.set(id, job);
    const ac = new AbortController();
    activeControllers.add(ac);
    const task = (async () => {
      try {
        const report = await runBlindAbJudge(effectiveReq, {
          store: deps.store, models: await deps.modelsOf(), sessionsDir: deps.sessionsDir,
          readOutput: deps.readAbOutput, renderVisual: deps.renderVisual, now: deps.now,
          signal: ac.signal, onProgress: (p) => { job.progress = p; job.updatedAt = deps.now().toISOString(); },
        });
        const total = report.evaluated + report.skipped + report.errors;
        job.progress = { total, completed: total, evaluated: report.evaluated, skipped: report.skipped, errors: report.errors };
        const verdicts = report.cases.map((c) => c.verdict).filter((v): v is ABVerdict => Boolean(v));
        job.status = abReq.v2Contract ? 'completed' : 'succeeded';
        job.verdicts = isBatch ? verdicts : [];
        job.verdict = !isBatch ? (verdicts[0] ?? null) : null;
        job.report = isBatch ? batchReportOf(report) : null;
        job.result = report;
        job.finishedAt = deps.now().toISOString();
        job.updatedAt = job.finishedAt;
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.finishedAt = deps.now().toISOString();
        job.updatedAt = job.finishedAt;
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
