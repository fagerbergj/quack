import { summarizeRun } from './compare.ts';
import { addTokens, emptyTokens, median } from './rates.ts';
import type {
  AbPreference,
  AgentTrialAssertions,
  DashboardArm,
  DashboardCaseCell,
  DashboardCaseRow,
  DashboardSummary,
  EvalRun,
  EvalSubject,
  EvalTrial,
  TokenUsage,
} from './types.ts';

const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;

/** Canonical model key for grouping trials in model-affinity scheduling (minimizes llama-swap evictions). */
export function primaryModelKey(subject: EvalSubject): string {
  if (subject.track === 'judge') return `${subject.judgeModel.provider}/${subject.judgeModel.modelId}`;
  return subject.model ? `${subject.model.provider}/${subject.model.modelId}` : `agent:${subject.agent}`;
}

/** Human-readable arm label describing model, decision model, and prompt override state. */
export function subjectLabel(subject: EvalSubject): string {
  if (subject.track === 'judge') {
    const jm = subject.judgeModel.modelId;
    return subject.decisionModel ? `${subject.decisionModel.modelId} + ${jm}` : jm;
  }
  const base = subject.model ? `${subject.model.provider}/${subject.model.modelId}` : `${subject.agent} (default)`;
  return subject.promptOverride ? `${base} [prompt]` : base;
}

function trialScore(t: EvalTrial): number | null {
  if (typeof t.verdict?.score === 'number') return t.verdict.score;
  const a = t.assertions as AgentTrialAssertions | undefined;
  return typeof a?.finalScore === 'number' ? a.finalScore : null;
}

function humanTallies(runId: string, prefs: AbPreference[]) {
  let [wins, losses, ties] = [0, 0, 0];
  for (const p of prefs) {
    if (p.leftRunId !== runId && p.rightRunId !== runId) continue;
    if (p.winner === 'tie') ties++;
    else if ((p.leftRunId === runId && p.winner === 'left') || (p.rightRunId === runId && p.winner === 'right')) wins++;
    else losses++;
  }
  return { humanWins: wins, humanLosses: losses, humanTies: ties };
}

function tokenAnatomy(tokens: TokenUsage, totalActiveMs: number) {
  const promptTotal = tokens.input + tokens.cacheRead;
  const genTotal = tokens.output + tokens.reasoning;
  return {
    cacheHitRate: promptTotal > 0 ? round(tokens.cacheRead / promptTotal) : null,
    reasoningShare: genTotal > 0 ? round(tokens.reasoning / genTotal) : null,
    tokensPerActiveSec: totalActiveMs > 0 && genTotal > 0 ? round(genTotal / (totalActiveMs / 1000), 1) : null,
  };
}

function isDominated(a: DashboardArm, others: DashboardArm[], metric: 'costPerTaskUsd' | 'medianActiveMs'): boolean {
  return others.some((b) =>
    b.runId !== a.runId
    && b.passRate >= a.passRate
    && b[metric] <= a[metric]
    && (b.passRate > a.passRate || b[metric] < a[metric]),
  );
}

function buildArm(run: EvalRun, trials: EvalTrial[], prefs: AbPreference[]): DashboardArm {
  const sum = run.summary ?? summarizeRun(run, trials);
  const done = trials.filter((t) => t.status === 'completed');
  const tokens = trials.reduce((acc, t) => addTokens(acc, t.metrics.tokens), emptyTokens());
  const totalActiveMs = done.reduce((s, t) => s + t.metrics.activeMs, 0);
  const meanActiveMs = done.length ? Math.round(totalActiveMs / done.length) : 0;
  const costPerTaskUsd = sum.totalTrials ? round(sum.totalCostUsd / sum.totalTrials, 6) : 0;
  const costPerPassedTaskUsd = sum.passedTrials > 0 ? round(sum.totalCostUsd / sum.passedTrials, 6) : null;
  const activeMsPerPassedTask = sum.passedTrials > 0 ? Math.round(totalActiveMs / sum.passedTrials) : null;
  const meanTurns = done.length ? round(done.reduce((s, t) => s + t.metrics.turns, 0) / done.length, 2) : 0;
  const meanRevisions = done.length ? round(done.reduce((s, t) => s + t.metrics.revisions, 0) / done.length, 2) : 0;
  return {
    runId: run.id, name: run.name, track: run.track, datasetId: run.datasetId, datasetVersion: run.datasetVersion,
    suiteId: run.suiteId, modelKey: primaryModelKey(run.subject), modelLabel: subjectLabel(run.subject),
    hasPromptOverride: run.subject.track === 'agent' && Boolean(run.subject.promptOverride),
    isBaseline: run.isBaseline, baselineTag: run.baselineTag, gitSha: run.gitSha, createdAt: run.createdAt,
    passRate: sum.passRate, meanScore: sum.meanScore, passedTrials: sum.passedTrials,
    completedTrials: sum.completedTrials, failedTrials: sum.failedTrials, totalTrials: sum.totalTrials,
    f1: sum.f1 ?? null, escalationRate: sum.escalationRate ?? null,
    totalCostUsd: sum.totalCostUsd, costPerTaskUsd, costPerPassedTaskUsd,
    medianActiveMs: sum.medianActiveMs, p90ActiveMs: sum.p90ActiveMs, meanActiveMs, activeMsPerPassedTask,
    medianJudgeMs: sum.medianJudgeMs, meanTurns, meanRevisions,
    tokens, ...tokenAnatomy(tokens, totalActiveMs), ...humanTallies(run.id, prefs),
    paretoCost: false, paretoSpeed: false,
  };
}

function buildCases(runs: EvalRun[], trialsByRun: Map<string, EvalTrial[]>, caseTitles: Map<string, string>): DashboardCaseRow[] {
  const byCase = new Map<string, { title: string; cells: Record<string, DashboardCaseCell> }>();
  for (const run of runs) {
    const grouped = new Map<string, EvalTrial[]>();
    for (const t of trialsByRun.get(run.id) ?? []) grouped.set(t.caseId, [...(grouped.get(t.caseId) ?? []), t]);
    for (const [caseId, ts] of grouped) {
      const hash = ts[0]?.caseHash ?? '';
      const row = byCase.get(caseId) ?? { title: caseTitles.get(hash) ?? caseId, cells: {} };
      const scores = ts.map(trialScore).filter((s): s is number => s !== null);
      const passedCount = ts.filter((t) => t.passed === true).length;
      row.cells[run.id] = {
        runId: run.id,
        passed: ts.length ? passedCount === ts.length : null,
        score: scores.length ? round(scores.reduce((a, b) => a + b, 0) / scores.length, 3) : null,
        activeMs: Math.round(median(ts.map((t) => t.metrics.activeMs))),
        costUsd: round(ts.reduce((s, t) => s + t.metrics.estimatedCostUsd, 0), 6),
        sessionKey: ts[0]?.sessionKey,
      };
      byCase.set(caseId, row);
    }
  }
  return [...byCase.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([caseId, r]) => ({ caseId, ...r }));
}

/** Aggregates completed runs into multi-model efficiency curves, Pareto flags, token anatomy, and per-case results. */
export function buildDashboard(
  runs: EvalRun[],
  trialsByRun: Map<string, EvalTrial[]>,
  caseTitles: Map<string, string>,
  preferences: AbPreference[],
  meta: { datasetId?: string; suiteId?: string; track?: EvalRun['track'] } = {},
): DashboardSummary {
  const arms = runs.map((r) => buildArm(r, trialsByRun.get(r.id) ?? [], preferences));
  for (const arm of arms) {
    arm.paretoCost = !isDominated(arm, arms, 'costPerTaskUsd');
    arm.paretoSpeed = !isDominated(arm, arms, 'medianActiveMs');
  }
  return { ...meta, arms, cases: buildCases(runs, trialsByRun, caseTitles), preferencesCount: preferences.length };
}
