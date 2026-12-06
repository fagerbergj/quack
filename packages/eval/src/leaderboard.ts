import { summarizeRun } from './compare.ts';
import { subjectLabel } from './dashboard.ts';
import { abWinRateOf, addTokens, emptyTokens, isTimeoutError, median, primaryModelKey, totalTokensOf } from './rates.ts';
import type {
  AbPreference,
  EvalRun,
  EvalTrack,
  EvalTrial,
  LeaderboardMode,
  LeaderboardModelRow,
  LeaderboardSuiteCell,
  LeaderboardSummary,
  Suite,
} from './types.ts';

const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;

type Candidate = { run: EvalRun; cell: LeaderboardSuiteCell; totalCostUsd: number; activeMs: number; tokens: ReturnType<typeof emptyTokens>; priced: boolean };

function buildCandidate(run: EvalRun, trials: EvalTrial[]): Candidate | null {
  const sum = run.summary ?? summarizeRun(run, trials);
  if (!sum.totalTrials) return null;
  const tokens = trials.reduce((acc, t) => addTokens(acc, t.metrics.tokens), emptyTokens());
  const totalTok = totalTokensOf(tokens);
  const priced = sum.totalCostUsd > 0 || totalTok === 0;
  const activeMs = trials.reduce((s, t) => s + t.metrics.activeMs, 0);
  const timeoutTrials = sum.timeoutTrials ?? trials.filter((t) => t.status === 'failed' && isTimeoutError(t.error)).length;
  const promptTotal = tokens.input + tokens.cacheRead;
  const genTotal = tokens.output + tokens.reasoning;
  return {
    run, totalCostUsd: sum.totalCostUsd, activeMs, tokens, priced: sum.totalCostUsd > 0,
    cell: {
      runId: run.id, runName: run.name, passRate: round(sum.passedTrials / sum.totalTrials),
      meanScore: sum.meanScore, passedTrials: sum.passedTrials, totalTrials: sum.totalTrials,
      medianActiveMs: sum.medianActiveMs,
      costPerTaskUsd: priced && sum.totalCostUsd > 0 ? round(sum.totalCostUsd / sum.totalTrials, 6) : null,
      tokensPerActiveSec: activeMs > 0 && genTotal > 0 ? round(genTotal / (activeMs / 1000), 1) : null,
      cacheHitRate: promptTotal > 0 ? round(tokens.cacheRead / promptTotal) : null,
      timeoutTrials, createdAt: run.createdAt,
    },
  };
}

function isBetter(a: Candidate, b: Candidate, mode: LeaderboardMode): boolean {
  if (mode === 'latest') return a.run.createdAt !== b.run.createdAt ? a.run.createdAt > b.run.createdAt : a.run.id > b.run.id;
  if (a.cell.passRate !== b.cell.passRate) return a.cell.passRate > b.cell.passRate;
  const [sa, sb] = [a.cell.meanScore ?? -1, b.cell.meanScore ?? -1];
  if (sa !== sb) return sa > sb;
  return a.cell.medianActiveMs < b.cell.medianActiveMs;
}

function modelAbTallies(modelKey: string, runModel: Map<string, string>, prefs: AbPreference[]) {
  let [wins, ties, losses] = [0, 0, 0];
  for (const p of prefs) {
    const [lm, rm] = [runModel.get(p.leftRunId), runModel.get(p.rightRunId)];
    if (!lm || !rm || lm === rm) continue;
    if (lm !== modelKey && rm !== modelKey) continue;
    if (p.winner === 'tie') ties++;
    else if ((lm === modelKey && p.winner === 'left') || (rm === modelKey && p.winner === 'right')) wins++;
    else losses++;
  }
  return { humanWins: wins, humanTies: ties, humanLosses: losses, abWinRate: abWinRateOf(wins, ties, losses) };
}

function isDominated(row: LeaderboardModelRow, all: LeaderboardModelRow[], valueOf: (r: LeaderboardModelRow) => number | null): boolean {
  const v = valueOf(row);
  if (v === null) return true;
  // Only compare against peers covering at least as many suites so a 1-suite model cannot dominate full-coverage models.
  return all.some((o) => {
    const ov = valueOf(o);
    return o.modelKey !== row.modelKey
      && o.suitesCovered >= row.suitesCovered
      && ov !== null
      && o.passRate >= row.passRate
      && ov <= v
      && (o.passRate > row.passRate || ov < v);
  });
}

function summarizeModel(
  modelKey: string,
  picks: Map<string, Candidate>,
  totalSuites: number,
  runModel: Map<string, string>,
  prefs: AbPreference[],
): LeaderboardModelRow {
  const list = [...picks.values()];
  const passedTrials = list.reduce((s, c) => s + c.cell.passedTrials, 0);
  const totalTrials = list.reduce((s, c) => s + c.cell.totalTrials, 0);
  const macroPassRate = list.length ? round(list.reduce((s, c) => s + c.cell.passRate, 0) / list.length) : 0;
  const scores = list.map((c) => c.cell.meanScore).filter((s): s is number => s !== null);
  const totalCostUsd = round(list.reduce((s, c) => s + c.totalCostUsd, 0), 6);
  const anyPriced = list.some((c) => c.priced);
  const tokens = list.reduce((acc, c) => addTokens(acc, c.tokens), emptyTokens());
  const tokActiveMs = list.filter((c) => totalTokensOf(c.tokens) > 0).reduce((s, c) => s + c.activeMs, 0);
  const promptTotal = tokens.input + tokens.cacheRead;
  const genTotal = tokens.output + tokens.reasoning;
  const latestRun = list.reduce((a, b) => (b.run.createdAt > a.run.createdAt ? b : a)).run;
  const suites: Record<string, LeaderboardSuiteCell> = {};
  for (const [sid, c] of picks) suites[sid] = c.cell;
  return {
    rank: 0,
    modelKey,
    modelLabel: latestRun.track === 'judge' ? subjectLabel(latestRun.subject) : modelKey,
    suitesCovered: list.length,
    totalSuites,
    passedTrials,
    totalTrials,
    passRate: totalTrials ? round(passedTrials / totalTrials) : 0,
    macroPassRate,
    meanScore: scores.length ? round(scores.reduce((s, n) => s + n, 0) / scores.length) : null,
    medianActiveMs: Math.round(median(list.map((c) => c.cell.medianActiveMs))),
    totalCostUsd,
    costPerTaskUsd: anyPriced && totalTrials ? round(totalCostUsd / totalTrials, 6) : null,
    tokensPerActiveSec: tokActiveMs > 0 && genTotal > 0 ? round(genTotal / (tokActiveMs / 1000), 1) : null,
    cacheHitRate: promptTotal > 0 ? round(tokens.cacheRead / promptTotal) : null,
    timeoutTrials: list.reduce((s, c) => s + c.cell.timeoutTrials, 0),
    ...modelAbTallies(modelKey, runModel, prefs),
    paretoCost: false,
    paretoSpeed: false,
    suites,
  };
}

/** Builds a cross-suite model leaderboard for one eval track (`agent` or `judge`). */
export function buildLeaderboard(
  allSuites: Suite[],
  allRuns: EvalRun[],
  trialsByRun: Map<string, EvalTrial[]>,
  prefs: AbPreference[],
  opts: { track?: EvalTrack; mode?: LeaderboardMode } = {},
): LeaderboardSummary {
  const track: EvalTrack = opts.track ?? 'agent';
  const mode: LeaderboardMode = opts.mode ?? 'latest';
  const trackSuites = allSuites.filter((s) => s.track === track).sort((a, b) => a.name.localeCompare(b.name));
  const finishedRuns = allRuns.filter((r) => r.track === track && (r.status === 'completed' || r.status === 'failed'));
  const runModel = new Map(finishedRuns.map((r) => [r.id, primaryModelKey(r.subject)]));
  const picksByModel = new Map<string, Map<string, Candidate>>();

  for (const run of finishedRuns) {
    const matched = trackSuites.filter((s) => run.suiteId === s.id || (!run.suiteId && run.datasetId === s.datasetId) || run.datasetId === s.datasetId);
    if (!matched.length) continue;
    const cand = buildCandidate(run, trialsByRun.get(run.id) ?? []);
    if (!cand) continue;
    const mk = primaryModelKey(run.subject);
    const perSuite = picksByModel.get(mk) ?? new Map<string, Candidate>();
    for (const s of matched) {
      const prev = perSuite.get(s.id);
      if (!prev || isBetter(cand, prev, mode)) perSuite.set(s.id, cand);
    }
    picksByModel.set(mk, perSuite);
  }

  const totalSuites = trackSuites.length;
  const rows = [...picksByModel.entries()].map(([mk, picks]) => summarizeModel(mk, picks, totalSuites, runModel, prefs));
  const majorTier = (r: LeaderboardModelRow) => (totalSuites <= 1 || r.suitesCovered * 2 >= totalSuites ? 1 : 0);
  rows.sort((a, b) =>
    majorTier(b) - majorTier(a)
    || b.passRate - a.passRate
    || (b.meanScore ?? -1) - (a.meanScore ?? -1)
    || b.suitesCovered - a.suitesCovered
    || a.medianActiveMs - b.medianActiveMs,
  );
  for (const [i, r] of rows.entries()) {
    r.rank = i + 1;
    r.paretoCost = !isDominated(r, rows, (x) => x.costPerTaskUsd);
    r.paretoSpeed = !isDominated(r, rows, (x) => (x.medianActiveMs > 0 ? x.medianActiveMs : null));
  }

  const datasetIds = new Set(trackSuites.map((s) => s.datasetId));
  const relevantPrefs = prefs.filter((p) => datasetIds.has(p.datasetId));
  return {
    track,
    mode,
    suites: trackSuites.map((s) => ({ suiteId: s.id, name: s.name, track: s.track, datasetId: s.datasetId, baselineRunId: s.baselineRunId ?? null })),
    models: rows,
    preferencesCount: relevantPrefs.length,
  };
}
