import { dedupeAbPreferences } from './ab-judge.ts';
import { summarizeRun, trialScore } from './compare.ts';
import { abWinRateOf, addTokens, emptyTokens, isTimeoutError, median, percentile, primaryModelKey, round, tokenRates } from './rates.ts';
import { summarizeFailures } from './stats.ts';
import type {
  AbPreference,
  DashboardArm,
  DashboardCaseCell,
  DashboardCaseRow,
  DashboardSummary,
  EvalRun,
  EvalSubject,
  EvalTrial,
} from './types.ts';

export { trialScore };

/** Human-readable arm label describing model, decision model, reasoning effort, and prompt override state. */
export function subjectLabel(subject: EvalSubject): string {
  if (subject.track === 'judge') {
    const jm = subject.judgeModel.modelId;
    return subject.decisionModel ? `${subject.decisionModel.modelId} + ${jm}` : jm;
  }
  const base = subject.model ? `${subject.model.provider}/${subject.model.modelId}` : `${subject.agent} (default)`;
  const effort = subject.model?.params?.thinkingLevel ? ` [${subject.model.params.thinkingLevel}]` : '';
  return `${base}${effort}${subject.promptOverride ? ' [prompt]' : ''}`;
}

function humanTallies(runId: string, dedupedHumanPrefs: readonly AbPreference[]) {
  let [wins, losses, ties] = [0, 0, 0];
  for (const p of dedupedHumanPrefs) {
    if (p.leftRunId !== runId && p.rightRunId !== runId) continue;
    if (p.winner === 'tie') ties++;
    else if ((p.leftRunId === runId && p.winner === 'left') || (p.rightRunId === runId && p.winner === 'right')) wins++;
    else losses++;
  }
  return { humanWins: wins, humanLosses: losses, humanTies: ties, abWinRate: abWinRateOf(wins, ties, losses) };
}

function isDominatedBy(a: DashboardArm, others: DashboardArm[], valueOf: (x: DashboardArm) => number | null): boolean {
  const av = valueOf(a);
  if (av === null) return true;
  return others.some((b) => {
    const bv = valueOf(b);
    return b.runId !== a.runId && bv !== null && b.passRate >= a.passRate && bv <= av && (b.passRate > a.passRate || bv < av);
  });
}

function armCostAndPace(sum: ReturnType<typeof summarizeRun>, done: EvalTrial[], walls: number[], totalActiveMs: number, totalTokens: number) {
  // Unpriced models report $0 across non-zero tokens; treat as unknown so they do not dominate priced arms.
  const priced = sum.totalCostUsd > 0 || totalTokens === 0;
  return {
    totalCostUsd: sum.totalCostUsd,
    costPerTaskUsd: priced && sum.totalTrials ? round(sum.totalCostUsd / sum.totalTrials, 6) : null,
    costPerPassedTaskUsd: priced && sum.passedTrials > 0 ? round(sum.totalCostUsd / sum.passedTrials, 6) : null,
    medianActiveMs: sum.medianActiveMs, p90ActiveMs: sum.p90ActiveMs,
    meanActiveMs: done.length ? Math.round(totalActiveMs / done.length) : 0,
    activeMsPerPassedTask: sum.passedTrials > 0 ? Math.round(totalActiveMs / sum.passedTrials) : null,
    totalWallMs: walls.reduce((s, n) => s + n, 0), medianWallMs: Math.round(median(walls)), p90WallMs: Math.round(percentile(walls, 90)),
    medianJudgeMs: sum.medianJudgeMs,
    meanTurns: done.length ? round(done.reduce((s, t) => s + t.metrics.turns, 0) / done.length, 2) : 0,
    meanRevisions: done.length ? round(done.reduce((s, t) => s + t.metrics.revisions, 0) / done.length, 2) : 0,
  };
}

function buildArm(run: EvalRun, trials: EvalTrial[], prefs: AbPreference[]): DashboardArm {
  const sum = run.summary ?? summarizeRun(run, trials);
  const done = trials.filter((t) => t.status === 'completed');
  const tokens = trials.reduce((acc, t) => addTokens(acc, t.metrics.tokens), emptyTokens());
  const rates = tokenRates(tokens, trials.reduce((s, t) => s + t.metrics.activeMs, 0));
  const failureCounts = summarizeFailures(trials);
  return {
    runId: run.id, name: run.name, track: run.track, datasetId: run.datasetId, datasetVersion: run.datasetVersion,
    suiteId: run.suiteId, modelKey: primaryModelKey(run.subject), modelLabel: subjectLabel(run.subject),
    hasPromptOverride: run.subject.track === 'agent' && Boolean(run.subject.promptOverride),
    isBaseline: run.isBaseline, baselineTag: run.baselineTag, gitSha: run.gitSha, createdAt: run.createdAt,
    passRate: sum.totalTrials ? round(sum.passedTrials / sum.totalTrials) : 0,
    meanScore: sum.meanScore, passedTrials: sum.passedTrials, completedTrials: sum.completedTrials,
    failedTrials: sum.failedTrials, totalTrials: sum.totalTrials,
    f1: sum.f1 ?? null, escalationRate: sum.escalationRate ?? null,
    ...armCostAndPace(sum, done, trials.map((t) => t.metrics.wallMs), done.reduce((s, t) => s + t.metrics.activeMs, 0), rates.totalTokens),
    timeoutTrials: trials.filter((t) => t.status === 'failed' && isTimeoutError(t.error)).length,
    ...(Object.keys(failureCounts).length && { failureCounts }),
    tokens, ...rates, ...humanTallies(run.id, prefs), paretoCost: false, paretoSpeed: false,
  };
}

function buildCases(runs: EvalRun[], trialsByRun: Map<string, EvalTrial[]>, caseTitles: Map<string, string>): DashboardCaseRow[] {
  const byCase = new Map<string, { title: string; cells: Record<string, DashboardCaseCell> }>();
  for (const run of runs) {
    const grouped = new Map<string, EvalTrial[]>();
    for (const t of trialsByRun.get(run.id) ?? []) grouped.set(t.caseId, [...(grouped.get(t.caseId) ?? []), t]);
    for (const [caseId, ts] of grouped) {
      const row = byCase.get(caseId) ?? { title: caseTitles.get(ts[0]?.caseHash ?? '') ?? caseId, cells: {} };
      const scores = ts.map(trialScore).filter((s): s is number => s !== null);
      row.cells[run.id] = {
        runId: run.id, passed: ts.length ? ts.every((t) => t.passed === true) : null,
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

function dashboardWarnings(runs: EvalRun[]): string[] {
  const dsIds = new Set(runs.map((r) => r.datasetId));
  if (dsIds.size > 1) return [`Runs span ${dsIds.size} different datasets; select one dataset for apples-to-apples curves.`];
  const versions = new Set(runs.map((r) => `${r.datasetId}@v${r.datasetVersion}`));
  return dsIds.size === 1 && versions.size > 1
    ? [`Runs span multiple dataset versions (${[...versions].map((v) => v.split('@')[1]).join(', ')}).`]
    : [];
}

/** Aggregates finished runs into multi-model efficiency curves, Pareto flags, token anatomy, and per-case results. */
export function buildDashboard(
  runs: EvalRun[], trialsByRun: Map<string, EvalTrial[]>, caseTitles: Map<string, string>,
  preferences: AbPreference[], meta: { datasetId?: string; suiteId?: string; track?: EvalRun['track'] } = {},
): DashboardSummary {
  const humanPrefs = preferences.filter((p) => (p.source ?? 'human') === 'human');
  const deduped = dedupeAbPreferences(humanPrefs);
  const arms = runs.map((r) => buildArm(r, trialsByRun.get(r.id) ?? [], deduped));
  for (const arm of arms) {
    arm.paretoCost = !isDominatedBy(arm, arms, (x) => x.costPerTaskUsd);
    arm.paretoSpeed = !isDominatedBy(arm, arms, (x) => (x.completedTrials > 0 ? x.medianActiveMs : null));
  }
  return { ...meta, warnings: dashboardWarnings(runs), arms, cases: buildCases(runs, trialsByRun, caseTitles), preferencesCount: humanPrefs.length };
}
