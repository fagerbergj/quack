import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { MutableModels, ThinkingLevel } from '@earendil-works/pi-ai';
import { badRequest, createAsyncJobManager, isPlainObject, notFound, unprocessable, wantsAsync } from '@quack/sdk';
import { runBlindAbJudge, type BlindAbRequest, type DecisionModelConfig } from './ab-judge.ts';
import { isModelRef, requireString, type JsonBody } from './app-validation.ts';
import type { RunPairBatch } from './arena.ts';
import { modelKey, round } from './rates.ts';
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
  return isPlainObject(raw) && (raw.kind === 'llm' || raw.kind === 'classifier') && typeof raw.modelId === 'string' && raw.modelId.trim().length > 0;
}

function parseOptionalNum(raw: unknown, pred: (n: number) => boolean, msg: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!pred(n)) throw badRequest(msg);
  return n;
}

function parseOptionalPositiveInt(raw: unknown, label: string): number | null {
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw unprocessable(`${label} must be a positive integer`, 'validation');
  return n;
}

function parseDecisionModel(raw: unknown): DecisionModelConfig | JudgeRef | null | undefined {
  if (raw == null) return raw as null | undefined;
  if (isJudgeRef(raw)) return { kind: raw.kind, modelId: raw.modelId.trim() };
  if (!isModelRef(raw)) throw badRequest('decisionModel must have provider and modelId, or kind and modelId');
  const dm = raw as ModelRef & Record<string, unknown>;
  const act = parseOptionalNum(dm.act, (n) => Number.isFinite(n) && n > 0.5 && n <= 1, 'decisionModel.act must be in (0.5, 1]');
  const maxInputTokens = parseOptionalNum(dm.maxInputTokens, (n) => Number.isInteger(n) && n >= 256, 'decisionModel.maxInputTokens must be an integer >= 256');
  return { provider: dm.provider, modelId: dm.modelId, ...(act !== undefined && { act }), ...(maxInputTokens !== undefined && { maxInputTokens }) };
}

function parseTasteProfileRef(raw: unknown): TasteProfileRef | undefined {
  if (raw == null) return undefined;
  if (!isPlainObject(raw)) throw unprocessable('tasteProfile must be an object', 'validation');
  if (raw.scope !== 'global' && raw.scope !== 'suite') throw unprocessable('tasteProfile.scope must be "global" or "suite"', 'validation');
  const suiteId = typeof raw.suiteId === 'string' ? raw.suiteId.trim() : '';
  if (raw.scope === 'suite' && !suiteId) throw unprocessable('tasteProfile.suiteId is required when scope is "suite"', 'validation');
  const version = parseOptionalPositiveInt(raw.version, 'tasteProfile.version');
  if (raw.modalities !== undefined && (!Array.isArray(raw.modalities) || raw.modalities.some((m) => typeof m !== 'string' || !MODALITIES.has(m as Modality)))) {
    throw unprocessable('tasteProfile.modalities must contain valid modalities', 'validation');
  }
  const modalities = raw.modalities as Modality[] | undefined;
  return { scope: raw.scope, suiteId: suiteId || null, version, ...(modalities && { modalities }) };
}

function parseEnumList<T extends string>(raw: unknown, allowed: readonly T[], msg: string): T[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((x) => !allowed.includes(x as T))) throw unprocessable(msg, 'validation');
  return raw as T[];
}

function parseVisual(raw: unknown): VisualEvaluationRequest | undefined {
  if (raw == null) return undefined;
  if (!isPlainObject(raw)) throw unprocessable('visual must be an object', 'validation');
  const viewports = parseEnumList(raw.viewports, ['desktop', 'mobile'] as const, 'visual.viewports must be desktop/mobile');
  const colorSchemes = parseEnumList(raw.colorSchemes, ['light', 'dark'] as const, 'visual.colorSchemes must be light/dark');
  const requireVision = raw.requireVision === undefined ? undefined : Boolean(raw.requireVision);
  return { ...(viewports && { viewports }), ...(colorSchemes && { colorSchemes }), ...(requireVision !== undefined && { requireVision }) };
}

export function isAsyncAbRequest(req: IncomingMessage, url: URL, body?: JsonBody): boolean {
  return wantsAsync(req, url)
    || body?.async === true
    || Boolean(body?.judge && Array.isArray(body.caseIds) && body.caseIds.length > 0);
}

function parseAbRunsAndJudge(store: EvalStore, b: JsonBody) {
  const v2Contract = Boolean(b.judge);
  const [left, right] = [store.getRun(requireString(b.leftRunId, 'leftRunId')), store.getRun(requireString(b.rightRunId, 'rightRunId'))];
  if (!left || !right) throw notFound('no such run');
  if (left.id === right.id) throw badRequest('leftRunId and rightRunId must be different runs');
  if (left.datasetId !== right.datasetId) throw badRequest('leftRunId and rightRunId must belong to the same dataset');
  if (!v2Contract && !isModelRef(b.judgeModel)) throw badRequest('judgeModel must have provider and modelId');
  if (v2Contract && !isJudgeRef(b.judge)) throw unprocessable('judge must have kind ("llm" | "classifier") and non-empty modelId', 'validation');
  return { left, right, v2Contract };
}

function parseAbThresholds(b: JsonBody) {
  const evaluationMode = (b.evaluationMode ?? 'auto') as EvaluationMode;
  if (!EVAL_MODES.has(evaluationMode)) throw unprocessable('evaluationMode must be auto, text, or visual', 'validation');
  const maxCases = b.maxCases === undefined ? 100 : Number(b.maxCases);
  if (!Number.isInteger(maxCases) || maxCases < 1 || maxCases > 200) throw badRequest('maxCases must be an integer between 1 and 200');
  let decisionConfidenceThreshold: number | undefined;
  if (b.decisionConfidenceThreshold !== undefined) {
    decisionConfidenceThreshold = Number(b.decisionConfidenceThreshold);
    if (!Number.isFinite(decisionConfidenceThreshold) || decisionConfidenceThreshold < 0 || decisionConfidenceThreshold > 1) {
      throw unprocessable('decisionConfidenceThreshold must be in [0, 1]', 'validation');
    }
  }
  return { evaluationMode, maxCases, decisionConfidenceThreshold, maxInputTokens: parseOptionalPositiveInt(b.maxInputTokens, 'maxInputTokens') };
}

function parseAbExecution(b: JsonBody, fallbackConcurrency: number | undefined, isV2: boolean) {
  if (b.reasoning !== undefined && (typeof b.reasoning !== 'string' || !AB_REASONING_SET.has(b.reasoning))) {
    throw badRequest(`reasoning must be one of: ${AB_REASONING_LEVELS.join(', ')}`);
  }
  const max = isV2 ? 16 : 8;
  const concurrency = b.concurrency === undefined ? Math.min(max, Math.max(1, fallbackConcurrency ?? (isV2 ? 4 : 2))) : Number(b.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > max) throw badRequest(`concurrency must be an integer between 1 and ${max}`);
  return { reasoning: b.reasoning as ThinkingLevel | 'off' | undefined, concurrency };
}

export function parseAbRequest(store: EvalStore, b: JsonBody, fallbackConcurrency?: number): BlindAbRequest {
  const { left, right, v2Contract } = parseAbRunsAndJudge(store, b);
  const { evaluationMode, maxCases, decisionConfidenceThreshold, maxInputTokens } = parseAbThresholds(b);
  const { reasoning, concurrency } = parseAbExecution(b, fallbackConcurrency, v2Contract);
  const caseIds = Array.isArray(b.caseIds) ? b.caseIds.filter((c): c is string => typeof c === 'string') : undefined;
  const caseId = typeof b.caseId === 'string' && b.caseId.trim() ? b.caseId.trim() : undefined;
  return {
    leftRunId: left.id, rightRunId: right.id,
    judgeModel: isModelRef(b.judgeModel) ? (b.judgeModel as ModelRef) : undefined,
    judge: v2Contract ? (b.judge as JudgeRef) : undefined,
    decisionModel: parseDecisionModel(b.decisionModel),
    decisionConfidenceThreshold, reasoning, concurrency, caseId, caseIds, maxCases,
    positionSwap: b.positionSwap === undefined ? true : Boolean(b.positionSwap),
    tasteProfile: parseTasteProfileRef(b.tasteProfile),
    evaluationMode, visual: parseVisual(b.visual), maxInputTokens, v2Contract,
  };
}

export type BatchJudgeOptions = Omit<BlindAbRequest, 'leftRunId' | 'rightRunId' | 'caseId' | 'caseIds'> & {
  suiteId?: string; datasetId?: string; includeBaseline?: boolean;
};

/** Parses judge, classifier, Constitution, and scope options for alignment checks and Arena automation. */
export function parseBatchJudgeOptions(b: JsonBody, fallbackConcurrency?: number): BatchJudgeOptions {
  const v2Contract = Boolean(b.judge);
  if (!v2Contract && !isModelRef(b.judgeModel)) throw badRequest('judgeModel must have provider and modelId, or specify judge');
  if (v2Contract && !isJudgeRef(b.judge)) throw unprocessable('judge must have kind ("llm" | "classifier") and non-empty modelId', 'validation');
  const { evaluationMode, maxCases, decisionConfidenceThreshold, maxInputTokens } = parseAbThresholds({ ...b, maxCases: b.maxCases ?? 48 });
  const { reasoning, concurrency } = parseAbExecution(b, fallbackConcurrency, true);
  return {
    judgeModel: isModelRef(b.judgeModel) ? (b.judgeModel as ModelRef) : undefined,
    judge: v2Contract ? (b.judge as JudgeRef) : undefined,
    decisionModel: parseDecisionModel(b.decisionModel),
    decisionConfidenceThreshold, reasoning, concurrency, maxCases,
    positionSwap: b.positionSwap === undefined ? true : Boolean(b.positionSwap),
    tasteProfile: parseTasteProfileRef(b.tasteProfile),
    evaluationMode, visual: parseVisual(b.visual), maxInputTokens, v2Contract: true,
    suiteId: typeof b.suiteId === 'string' && b.suiteId.trim() ? b.suiteId.trim() : undefined,
    datasetId: typeof b.datasetId === 'string' && b.datasetId.trim() ? b.datasetId.trim() : undefined,
    includeBaseline: Boolean(b.includeBaseline),
  };
}

/** Groups the user's most recent human Arena votes into run-pair batches for alignment testing. */
export function collectHumanVotedBatches(store: EvalStore, opts: { suiteId?: string; datasetId?: string; maxCases: number }): RunPairBatch[] {
  const suite = opts.suiteId ? (store.getSuite(opts.suiteId) ?? store.getSuiteByName(opts.suiteId)) : undefined;
  const datasetId = opts.datasetId ?? suite?.datasetId;
  const seen = new Set<string>();
  const validRuns = new Map<string, boolean>();
  const hasRun = (id: string) => validRuns.get(id) ?? (validRuns.set(id, Boolean(store.getRun(id))), validRuns.get(id)!);
  const byPair = new Map<string, RunPairBatch>();
  let count = 0;
  for (const p of store.listPreferences({ datasetId, source: 'human' })) {
    if (count >= opts.maxCases) break;
    if (!hasRun(p.leftRunId) || !hasRun(p.rightRunId)) continue;
    const [leftRunId, rightRunId] = p.leftRunId < p.rightRunId ? [p.leftRunId, p.rightRunId] : [p.rightRunId, p.leftRunId];
    const canon = `${p.datasetId}\0${p.caseId}\0${leftRunId}\0${rightRunId}`;
    if (seen.has(canon)) continue;
    seen.add(canon);
    const key = `${leftRunId}\0${rightRunId}`;
    const batch = byPair.get(key) ?? { leftRunId, rightRunId, caseIds: [] };
    batch.caseIds.push(p.caseId);
    byPair.set(key, batch);
    count++;
  }
  return [...byPair.values()];
}

function judgeLabel(req: Pick<BlindAbRequest, 'judge' | 'judgeModel' | 'decisionModel'>): string {
  const jm = req.judge ? req.judge.modelId : modelKey(req.judgeModel!.provider, req.judgeModel!.modelId);
  if (!req.decisionModel) return jm;
  const dm = 'provider' in req.decisionModel ? modelKey(req.decisionModel.provider, req.decisionModel.modelId) : req.decisionModel.modelId;
  return `${dm} + ${jm}`;
}

function batchReportOf(report: AbJudgeRunReport, verdicts: ABVerdict[]): ABBatchReport {
  const meanScore = verdicts.length ? round(verdicts.reduce((s, v) => s + v.score, 0) / verdicts.length) : null;
  return {
    total: report.evaluated + report.skipped + report.errors,
    evaluated: report.evaluated, skipped: report.skipped, errors: report.errors,
    winsA: report.winsLeft, winsB: report.winsRight, ties: report.ties,
    meanScore, verdictIds: verdicts.map((v) => v.id),
  };
}

const cloneJob = (job: AbJudgeJob): AbJudgeJob => ({ ...job, progress: { ...job.progress }, verdicts: [...job.verdicts] });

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
  const mgr = createAsyncJobManager<AbJudgeJob>({
    maxJobs: MAX_STORED_JOBS,
    isRunning: (j) => j.status === 'running' || j.status === 'queued',
  });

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
    mgr.track(job, async (signal) => {
      try {
        const report = await runBlindAbJudge(effectiveReq, {
          store: deps.store, models: await deps.modelsOf(), sessionsDir: deps.sessionsDir,
          readOutput: deps.readAbOutput, renderVisual: deps.renderVisual, now: deps.now,
          signal, onProgress: (p) => { job.progress = p; job.updatedAt = deps.now().toISOString(); },
        });
        const total = report.evaluated + report.skipped + report.errors;
        const verdicts = report.cases.map((c) => c.verdict).filter((v): v is ABVerdict => Boolean(v));
        Object.assign(job, {
          progress: { total, completed: total, evaluated: report.evaluated, skipped: report.skipped, errors: report.errors },
          status: abReq.v2Contract ? 'completed' : 'succeeded',
          verdicts: isBatch ? verdicts : [],
          verdict: !isBatch ? (verdicts[0] ?? null) : null,
          report: isBatch ? batchReportOf(report, verdicts) : null,
          result: report,
        });
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        job.finishedAt = deps.now().toISOString();
        job.updatedAt = job.finishedAt;
      }
    });
    return cloneJob(job);
  }

  function startMultiPairJob(batches: RunPairBatch[], opts: BatchJudgeOptions): AbJudgeJob {
    const first = batches[0];
    if (!first) throw unprocessable('no eligible pairs to judge', 'no-pairs');
    let pinned: AbJudgeJob['tasteProfilePinned'] = null;
    let tasteRef = opts.tasteProfile;
    if (tasteRef) {
      const compiled = compileTasteGuidance(deps.store, tasteRef);
      pinned = { version: compiled.version, scope: compiled.scope, resolver: compiled.resolver };
      tasteRef = { ...tasteRef, scope: compiled.scope, version: compiled.version };
    }
    const passes: Array<TasteProfileRef | undefined> = opts.includeBaseline && tasteRef ? [undefined, tasteRef] : [tasteRef];
    const totalCases = batches.reduce((s, b) => s + b.caseIds.length, 0) * passes.length;
    const id = `abjob_${randomUUID().slice(0, 12)}`;
    const at = deps.now().toISOString();
    const job: AbJudgeJob = {
      id, jobId: id, status: 'running', leftRunId: first.leftRunId, rightRunId: first.rightRunId,
      judgeModel: judgeLabel(opts),
      progress: { total: totalCases, completed: 0, evaluated: 0, skipped: 0, errors: 0 },
      verdict: null, verdicts: [], report: null, tasteProfilePinned: pinned, error: null,
      createdAt: at, updatedAt: at,
    };
    mgr.track(job, async (signal) => {
      try {
        const models = await deps.modelsOf();
        const verdicts: ABVerdict[] = [];
        let [doneBase, evalBase, skipBase, errBase, winsA, winsB, ties] = [0, 0, 0, 0, 0, 0, 0];
        for (const tasteProfile of passes) {
          for (const batch of batches) {
            if (signal.aborted) break;
            const report = await runBlindAbJudge({
              ...opts, leftRunId: batch.leftRunId, rightRunId: batch.rightRunId, caseIds: batch.caseIds, tasteProfile,
            }, {
              store: deps.store, models, sessionsDir: deps.sessionsDir, readOutput: deps.readAbOutput, renderVisual: deps.renderVisual, now: deps.now, signal,
              onProgress: (p) => {
                job.progress = { total: totalCases, completed: doneBase + p.completed, evaluated: evalBase + p.evaluated, skipped: skipBase + p.skipped, errors: errBase + p.errors };
                job.updatedAt = deps.now().toISOString();
              },
            });
            doneBase += report.evaluated + report.skipped + report.errors;
            evalBase += report.evaluated;
            skipBase += report.skipped;
            errBase += report.errors;
            winsA += report.winsLeft;
            winsB += report.winsRight;
            ties += report.ties;
            verdicts.push(...report.cases.map((c) => c.verdict).filter((v): v is ABVerdict => Boolean(v)));
          }
        }
        const meanScore = verdicts.length ? round(verdicts.reduce((s, v) => s + v.score, 0) / verdicts.length) : null;
        Object.assign(job, {
          progress: { total: totalCases, completed: doneBase, evaluated: evalBase, skipped: skipBase, errors: errBase },
          status: 'completed', verdicts,
          report: { total: doneBase, evaluated: evalBase, skipped: skipBase, errors: errBase, winsA, winsB, ties, meanScore, verdictIds: verdicts.map((v) => v.id) },
        });
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        job.finishedAt = deps.now().toISOString();
        job.updatedAt = job.finishedAt;
      }
    });
    return cloneJob(job);
  }

  return {
    startAsync,
    startMultiPairJob,
    get: (id: string) => { const j = mgr.get(id); return j ? cloneJob(j) : undefined; },
    waitIdle: mgr.waitIdle,
    stop: mgr.stop,
  };
}
