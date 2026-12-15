import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClassifierModel, MutableModels } from '@earendil-works/pi-ai';
import { defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { rejudge, type Cause, type CheckDecl, type Declaration, type Inputs, type JudgeOptions, type Rubric, type Verdict } from '@quack/judge';
import type { EvalAdapter } from '@quack/sdk';
import type { BlobStore } from './blobs.ts';
import { choiceOf, decisionOnly, outcomes, type Outcome } from './decision-only.ts';
import { driveTool } from './driver.ts';
import { addTokens, emptyTokens, estimateCost } from './rates.ts';
import type { EvalCase, JudgeCaseBody, JudgeCriteria, JudgeLabels, JudgeSubject, JudgeTrialAssertions, ModelRate, TrialMetrics } from './types.ts';

export type JudgeRunnerDeps = {
  adapters: EvalAdapter[];
  models: MutableModels;
  blobs: BlobStore;
  rateOf: (provider: string, modelId: string) => ModelRate | undefined;
  rejudgeFn?: typeof rejudge;
  now?: () => number;
};

export type JudgeTrialOutput = {
  verdict: Verdict | null;
  assertions: JudgeTrialAssertions;
  passed: boolean;
  metrics: TrialMetrics;
};

function wrapModelsForTelemetry(api: ToolExecutionApi, signal?: AbortSignal) {
  const requests: Record<string, number> = {};
  const tokensByModel = new Map<string, TrialMetrics['tokens']>();
  let totalTokens = emptyTokens();
  const recordUsage = (modelId: string, usage?: Partial<TrialMetrics['tokens']>) => {
    if (!usage) return;
    totalTokens = addTokens(totalTokens, usage);
    tokensByModel.set(modelId, addTokens(tokensByModel.get(modelId) ?? emptyTokens(), usage));
  };
  const meteredModels = new Proxy(api.models, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop !== 'classify' && prop !== 'completeSimple') return value.bind(target);
      return async (model: { id: string }, ...rest: unknown[]) => {
        if (signal?.aborted) throw new Error('trial cancelled');
        requests[model.id] = (requests[model.id] ?? 0) + 1;
        const result = (await value.apply(target, [model, ...rest])) as { usage?: Partial<TrialMetrics['tokens']> } | undefined;
        recordUsage(model.id, result?.usage);
        return result;
      };
    },
  });
  const meteredApi = new Proxy(api, {
    get(target, prop) {
      if (prop === 'models') return meteredModels;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { api: meteredApi, requests, tokens: () => totalTokens, tokensByModel: () => tokensByModel };
}

function filterRubric(rubric: Rubric, checks?: string[]): Rubric {
  if (!checks?.length) return rubric;
  const keep = new Set(checks);
  const criteria = rubric.criteria
    .map((c) => ({ ...c, checks: c.checks.filter((k) => keep.has(k.id) || keep.has(`${c.id}.${k.id}`)) }))
    .filter((c) => c.checks.length > 0);
  return { ...rubric, criteria };
}

function filterDeclaration(decl: Declaration, rubric: Rubric, units?: string[]): Declaration {
  const keepIds = new Set(rubric.criteria.flatMap((c) => c.checks.map((k) => k.id)));
  const filteredChecks: Declaration['checks'] = {};
  for (const [id, spec] of Object.entries(decl.checks)) if (keepIds.has(id)) filteredChecks[id] = spec;
  if (!units?.length) return { ...decl, checks: filteredChecks };
  const activeScopes = new Set(Object.values(filteredChecks).map((spec) => spec.scope));
  const filteredScopes: Declaration['scopes'] = {};
  for (const [name, scope] of Object.entries(decl.scopes)) {
    const names = units.map((u) => (u.startsWith(`${name} `) ? u.slice(name.length + 1) : u));
    filteredScopes[name] = activeScopes.has(name) ? { ...scope, split: { ...scope.split, names } } : scope;
  }
  return { scopes: filteredScopes, checks: filteredChecks };
}

function findAdapter(adapters: EvalAdapter[], subject: JudgeSubject, body?: JudgeCaseBody): EvalAdapter {
  const matching = adapters.filter((a) => a.kind === subject.artifactKind && a.judge);
  const rubricName = subject.rubricName ?? body?.rubricName;
  const found = rubricName ? matching.find((a) => (a.judge!.rubric as Rubric).name === rubricName) : matching[0];
  if (!found) throw new Error(`no judge evalAdapter for kind "${subject.artifactKind}"${rubricName ? ` rubric "${rubricName}"` : ''}`);
  return found;
}

type Confusion = { tp: number; fp: number; tn: number; fn: number };

function recordConfusion(c: Confusion, expectFlag: boolean, predFlag: boolean): void {
  if (expectFlag && predFlag) c.tp++;
  else if (!expectFlag && predFlag) c.fp++;
  else if (!expectFlag && !predFlag) c.tn++;
  else c.fn++;
}

function collectFlaggedUnits(verdict: Verdict, unitOutcomes?: Record<string, Record<string, Outcome>>): Set<string> {
  const flagged = new Set<string>();
  for (const c of verdict.checks) for (const m of c.marks ?? []) flagged.add(m);
  for (const items of Object.values(unitOutcomes ?? {})) for (const [u, o] of Object.entries(items)) if (o === 'no') flagged.add(u);
  return flagged;
}

function scoreLabels(verdict: Verdict, labels: JudgeLabels, unitOutcomes?: Record<string, Record<string, Outcome>>) {
  const c: Confusion = { tp: 0, fp: 0, tn: 0, fn: 0 };
  const unitEntries = Object.entries(labels.units ?? {});
  if (unitEntries.length) {
    const flagged = collectFlaggedUnits(verdict, unitOutcomes);
    for (const [unit, { flag }] of unitEntries) recordConfusion(c, flag, flagged.has(unit));
  } else if (labels.expectedPassed !== undefined) {
    recordConfusion(c, !labels.expectedPassed, !verdict.passed);
  }
  const precision = c.tp + c.fp > 0 ? c.tp / (c.tp + c.fp) : null;
  const recall = c.tp + c.fn > 0 ? c.tp / (c.tp + c.fn) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  return { ...c, precision, recall, f1 };
}

function tallyEscalations(verdict: Verdict, decisionModelId?: string, maxRate?: number) {
  let [clef, esc, reused, outages] = [0, 0, 0, 0];
  const causes: Partial<Record<Cause, number>> = {};
  const overBudget: string[] = [];
  for (const c of verdict.checks) {
    const cClef = decisionModelId ? (c.resolvers[decisionModelId] ?? 0) : 0;
    const cEsc = Object.entries(c.resolvers).reduce((n, [r, k]) => (r === 'code' || r === decisionModelId ? n : n + k), 0);
    clef += cClef;
    esc += cEsc;
    reused += Object.keys(c.reused ?? {}).length;
    for (const [cause, count] of Object.entries(c.escalated ?? {})) {
      if (cause === 'outage') outages += count ?? 0;
      causes[cause as Cause] = (causes[cause as Cause] ?? 0) + (count ?? 0);
    }
    if (maxRate !== undefined && cClef + cEsc > 0 && cEsc / (cClef + cEsc) > maxRate) overBudget.push(`${c.criterion}.${c.id}`);
  }
  const escalationRate = clef + esc > 0 ? esc / (clef + esc) : null;
  return { clef, esc, reused, outages, causes, escalationRate, overBudget };
}

function buildJudgeOutput(
  verdict: Verdict,
  labels: JudgeLabels,
  subject: JudgeSubject,
  criteria: JudgeCriteria,
  deps: JudgeRunnerDeps,
  state: { judgeMs: number; requests: Record<string, number>; tokens: TrialMetrics['tokens']; byModel: Map<string, TrialMetrics['tokens']>; decisionVerdict?: 'pass' | 'fail' | 'open'; unitOutcomes?: Record<string, Record<string, Outcome>> },
): JudgeTrialOutput {
  const scored = scoreLabels(verdict, labels, state.unitOutcomes);
  const esc = tallyEscalations(verdict, subject.decisionModel?.modelId, criteria.maxEscalationRate ?? criteria.budgets?.maxEscalationRate);
  const judgeCost = estimateCost(state.byModel.get(subject.judgeModel.modelId) ?? emptyTokens(), deps.rateOf(subject.judgeModel.provider, subject.judgeModel.modelId));
  const decisionCost = subject.decisionModel ? estimateCost(state.byModel.get(subject.decisionModel.modelId) ?? emptyTokens(), deps.rateOf(subject.decisionModel.provider, subject.decisionModel.modelId)) : 0;
  const totalOutages = esc.outages + (subject.decisionOnly ? 0 : verdict.undecided.length);
  const metrics: TrialMetrics = {
    wallMs: state.judgeMs, queueWaitMs: 0, activeMs: state.judgeMs, judgeMs: state.judgeMs, turns: 0, revisions: 0,
    requestsByModel: state.requests, tokens: state.tokens, estimatedCostUsd: Math.round((judgeCost + decisionCost) * 1_000_000) / 1_000_000,
    clefSettled: esc.clef, escalated: esc.esc, reused: esc.reused, outages: totalOutages, escalationCauses: esc.causes,
  };
  const assertions: JudgeTrialAssertions = {
    ...scored, escalationRate: esc.escalationRate, overBudgetChecks: esc.overBudget,
    ...(state.decisionVerdict && { decisionOnlyVerdict: state.decisionVerdict }), ...(state.unitOutcomes && { unitOutcomes: state.unitOutcomes }),
  };
  const noOutages = criteria.requireZeroOutages === false || totalOutages === 0;
  const f1Ok = criteria.minF1 === undefined || (scored.f1 !== null && scored.f1 >= criteria.minF1);
  const passed = noOutages && esc.overBudget.length === 0 && f1Ok && (labels.expectedPassed === undefined || verdict.passed === labels.expectedPassed);
  return { verdict, assertions, passed, metrics };
}

/** Runs one Judge Track trial directly against @quack/judge without starting an agent session. */
export async function runJudgeTrial(evalCase: EvalCase, subject: JudgeSubject, criteria: JudgeCriteria, deps: JudgeRunnerDeps, memoPrefix: string, signal?: AbortSignal): Promise<JudgeTrialOutput> {
  if (signal?.aborted) throw new Error('trial cancelled');
  const body = evalCase.body as JudgeCaseBody;
  const labels = evalCase.labels as JudgeLabels;
  const adapter = findAdapter(deps.adapters, subject, body);
  const rubric = filterRubric(adapter.judge!.rubric as Rubric, subject.checks ?? body.checks);
  const declaration = filterDeclaration(adapter.judge!.declaration as Declaration, rubric, body.units);
  const now = deps.now ?? Date.now;
  const runRejudge = deps.rejudgeFn ?? rejudge;
  const dir = mkdtempSync(join(tmpdir(), 'quack-judge-trial-'));
  let lastVerdict: Verdict | null = null;
  let decisionVerdict: 'pass' | 'fail' | 'open' | undefined;
  let unitOutcomes: Record<string, Record<string, Outcome>> | undefined;
  let requests: Record<string, number> = {};
  let tokens = emptyTokens();
  let byModel = new Map<string, TrialMetrics['tokens']>();
  const started = now();
  try {
    const tool = defineTool({
      name: 'eval_judge',
      description: 'judge trial',
      parameters: obj({}),
      async execute(_a, api, ctx) {
        const inst = wrapModelsForTelemetry(api, signal);
        const decls = new Map<string, CheckDecl>(rubric.criteria.flatMap((c) => c.checks.map((k) => [`${c.id}.${k.id}`, declaration.checks[k.id]])));
        for (const v of body.versions) {
          if (signal?.aborted) throw new Error('trial cancelled');
          const raw = deps.blobs.getText(v.evidenceInputsBlob);
          if (!raw) throw new Error(`missing evidence blob ${v.evidenceInputsBlob}`);
          const inputs = JSON.parse(raw) as Inputs;
          const sealed = { kind: body.artifactKind, version: v.version, hash: '', content: v.content, sealedAt: 0, verdict: null };
          const registeredCap = subject.decisionModel
            ? api.models.getAllModels(subject.decisionModel.provider).find(
                (m): m is ClassifierModel<never> => m.id === subject.decisionModel!.modelId && m.type === 'classifier',
              )?.contextWindow
            : undefined;
          const defaultCap = typeof registeredCap === 'number' && registeredCap > 0 ? registeredCap : 8192;
          const dm = subject.decisionModel ? { ...subject.decisionModel, maxInputTokens: subject.decisionModel.maxInputTokens ?? defaultCap } : undefined;
          const opts: JudgeOptions = { kind: body.artifactKind, rubric, maxRevisions: 0, decisionModel: dm, judgeModel: subject.judgeModel, ...(subject.reuse && { reuse: true }), declaration, inputs: async () => inputs };
          const memo = `${memoPrefix}:v${v.version}`;
          const only = subject.decisionOnly ? decisionOnly(inst.api, memo) : undefined;
          lastVerdict = await runRejudge(only?.api ?? inst.api, opts, sealed, memo, ctx);
          if (only) {
            const as = async (pass: boolean) => (await runRejudge(decisionOnly(inst.api, memo, (ask) => choiceOf(decls.get(ask)!, pass)).api, opts, sealed, memo, ctx)).passed;
            decisionVerdict = only.down().size > 0 ? 'open' : (await as(false)) ? 'pass' : (await as(true)) ? 'open' : 'fail';
            unitOutcomes = Object.fromEntries(lastVerdict.checks.map((c) => [`${c.criterion}.${c.id}`, outcomes(only, `${c.criterion}.${c.id}`, decls.get(`${c.criterion}.${c.id}`), 0.8)]));
          }
        }
        requests = inst.requests;
        tokens = inst.tokens();
        byModel = inst.tokensByModel();
        return { output: [{ type: 'text', text: 'ok' }] };
      },
    });
    await driveTool(deps.models, dir, tool, memoPrefix);
    if (signal?.aborted) throw new Error('trial cancelled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return buildJudgeOutput(lastVerdict!, labels, subject, criteria, deps, { judgeMs: Math.max(0, now() - started), requests, tokens, byModel, decisionVerdict, unitOutcomes });
}
