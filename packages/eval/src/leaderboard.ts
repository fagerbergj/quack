import { dedupeAbPreferences } from './ab-judge.ts';
import { computeBradleyTerryRatings, MIN_VOTES_FOR_RATING, scoreFromPreference, type GradedComparison, type ModelRatingResult } from './bradley-terry.ts';
import { summarizeRun } from './compare.ts';
import { abWinRateOf, addTokens, emptyTokens, isTimeoutError, median, percentile, primaryModelKey, round, tokenRates, totalTokensOf } from './rates.ts';
import type {
  AbPreference,
  CorrectnessPillar,
  EvalRun,
  EvalTrack,
  EvalTrial,
  FreshnessSummary,
  LeaderboardEntry,
  LeaderboardMode,
  LeaderboardModelRow,
  LeaderboardSortBy,
  LeaderboardSuiteCell,
  LeaderboardSummary,
  PreferencePillar,
  Suite,
  SystemsPillar,
  TasteAlignedJudgeSignal,
  TasteScopeType,
} from './types.ts';

type Candidate = {
  run: EvalRun; cell: LeaderboardSuiteCell; totalCostUsd: number; activeMs: number;
  trialActiveMs: number[]; trialScores: number[]; cases: number; tokens: ReturnType<typeof emptyTokens>;
};

function buildCandidate(run: EvalRun, trials: EvalTrial[], suiteId: string, latestDatasetVersion: number): Candidate | null {
  const sum = run.summary ?? summarizeRun(run, trials);
  if (!sum.totalTrials) return null;
  const tokens = trials.reduce((acc, t) => addTokens(acc, t.metrics.tokens), emptyTokens());
  const activeMs = trials.reduce((s, t) => s + t.metrics.activeMs, 0);
  const { totalTokens, cacheHitRate, tokensPerActiveSec } = tokenRates(tokens, activeMs);
  const priced = sum.totalCostUsd > 0 || totalTokens === 0;
  const evaluatedVersion = Math.max(1, run.datasetVersion);
  const trialScores = trials.map((t) => t.verdict?.score).filter((v): v is number => typeof v === 'number');
  return {
    run, totalCostUsd: sum.totalCostUsd, activeMs, tokens,
    trialActiveMs: trials.filter((t) => t.status === 'completed').map((t) => t.metrics.activeMs),
    trialScores: trialScores.length ? trialScores : (sum.meanScore != null ? [sum.meanScore] : []),
    cases: new Set(trials.map((t) => t.caseId)).size || sum.totalTrials,
    cell: {
      suiteId, datasetId: run.datasetId, latestDatasetVersion, evaluatedDatasetVersion: evaluatedVersion,
      freshness: evaluatedVersion >= latestDatasetVersion ? 'current' : 'stale',
      runId: run.id, runName: run.name, evaluatedAt: run.finishedAt ?? run.createdAt,
      passRate: round(sum.passedTrials / sum.totalTrials), meanScore: sum.meanScore,
      passedTrials: sum.passedTrials, totalTrials: sum.totalTrials, trials: sum.totalTrials,
      medianActiveMs: sum.medianActiveMs,
      costPerTaskUsd: priced && sum.totalTrials ? round(sum.totalCostUsd / sum.totalTrials, 6) : null,
      tokensPerActiveSec, cacheHitRate,
      timeoutTrials: sum.timeoutTrials ?? trials.filter((t) => t.status === 'failed' && isTimeoutError(t.error)).length,
      createdAt: run.createdAt,
    },
  };
}

function isBetter(a: Candidate, b: Candidate, mode: LeaderboardMode): boolean {
  if (mode === 'latest') return a.run.createdAt !== b.run.createdAt ? a.run.createdAt > b.run.createdAt : a.run.id > b.run.id;
  if ((a.cell.passRate ?? -1) !== (b.cell.passRate ?? -1)) return (a.cell.passRate ?? -1) > (b.cell.passRate ?? -1);
  if ((a.cell.meanScore ?? -1) !== (b.cell.meanScore ?? -1)) return (a.cell.meanScore ?? -1) > (b.cell.meanScore ?? -1);
  return a.cell.medianActiveMs < b.cell.medianActiveMs;
}

function buildComparisons(prefs: AbPreference[], runModel: Map<string, string>): GradedComparison[] {
  const comps: GradedComparison[] = [];
  for (const p of prefs) {
    const [mA, mB] = [runModel.get(p.leftRunId), runModel.get(p.rightRunId)];
    if (mA && mB && mA !== mB) comps.push({ modelA: mA, modelB: mB, score: scoreFromPreference(p) });
  }
  return comps;
}

const preferencePillarOf = (r: ModelRatingResult | undefined): PreferencePillar => r
  ? { rating: r.rating, ratingCi: r.ratingCi, voteCount: r.voteCount, provisional: r.provisional, wins: r.wins, ties: r.ties, losses: r.losses, winRate: r.winRate, meanMargin: r.meanMargin, ratingMethod: 'bradley-terry' }
  : { rating: null, ratingCi: null, voteCount: 0, provisional: true, wins: 0, ties: 0, losses: 0, winRate: null, meanMargin: null, ratingMethod: 'bradley-terry' };

function judgeSignalOf(modelKey: string, r: ModelRatingResult | undefined, tasteJudgePrefs: AbPreference[], runModel: Map<string, string>): TasteAlignedJudgeSignal | null {
  if (!r || r.voteCount === 0) return null;
  const latest = tasteJudgePrefs.find((p) => {
    const [mA, mB] = [runModel.get(p.leftRunId), runModel.get(p.rightRunId)];
    return mA && mB && mA !== mB && (mA === modelKey || mB === modelKey);
  });
  return {
    source: 'automated-judge', judgeModel: latest?.judgeModel ?? null,
    judgeWinRate: r.winRate, judgeVoteCount: r.voteCount, meanJudgeScore: r.meanMargin,
    tasteProfileVersion: latest?.tasteProfileVersion ?? null,
    tasteProfileScope: (latest?.tasteProfileScope as TasteScopeType | null | undefined) ?? null,
    judgeRating: r.rating, judgeRatingCi: r.ratingCi,
  };
}

function isDominatedLegacy(row: LeaderboardModelRow, all: LeaderboardModelRow[], valueOf: (r: LeaderboardModelRow) => number | null): boolean {
  const v = valueOf(row);
  if (v === null) return true;
  return all.some((o) => {
    const ov = valueOf(o);
    return o.modelKey !== row.modelKey && o.suitesCovered >= row.suitesCovered && ov !== null && o.passRate >= row.passRate && ov <= v && (o.passRate > row.passRate || ov < v);
  });
}

function dominatesOnPillars(a: LeaderboardEntry, b: LeaderboardEntry): boolean {
  if (a.correctness.suiteCoverage.coveredSuites < b.correctness.suiteCoverage.coveredSuites) return false;
  const [aPass, bPass] = [a.correctness.passRate, b.correctness.passRate];
  const [aLat, bLat] = [a.systems.medianActiveLatencyMs ?? Infinity, b.systems.medianActiveLatencyMs ?? Infinity];
  const bothRated = a.preference.rating != null && b.preference.rating != null;
  const [aPref, bPref] = bothRated ? [a.preference.rating!, b.preference.rating!] : [0, 0];
  return aPass >= bPass && aLat <= bLat && (!bothRated || aPref >= bPref)
    && (aPass > bPass || aLat < bLat || (bothRated && aPref > bPref));
}

const missingCell = (suite: Suite, latestDatasetVersion: number): LeaderboardSuiteCell => ({
  suiteId: suite.id, datasetId: suite.datasetId, latestDatasetVersion, evaluatedDatasetVersion: null,
  freshness: 'missing', runId: null, evaluatedAt: null, passRate: null, meanScore: null,
  passedTrials: 0, totalTrials: 0, trials: 0, medianActiveMs: 0, costPerTaskUsd: null,
  tokensPerActiveSec: null, cacheHitRate: null, timeoutTrials: 0, createdAt: null,
});

function aggregateCandidateMetrics(list: Candidate[]) {
  const passedTrials = list.reduce((s, c) => s + c.cell.passedTrials, 0);
  const totalTrials = list.reduce((s, c) => s + c.cell.totalTrials, 0);
  const totalCases = list.reduce((s, c) => s + c.cases, 0);
  const scores = list.map((c) => c.cell.meanScore).filter((s): s is number => s !== null);
  const allTrialScores = list.flatMap((c) => c.trialScores);
  const allTrialLatencies = list.flatMap((c) => c.trialActiveMs);
  const totalCostUsd = round(list.reduce((s, c) => s + c.totalCostUsd, 0), 6);
  const tokens = list.reduce((acc, c) => addTokens(acc, c.tokens), emptyTokens());
  const tokActiveMs = list.filter((c) => totalTokensOf(c.tokens) > 0).reduce((s, c) => s + c.activeMs, 0);
  const { totalTokens, cacheHitRate, tokensPerActiveSec } = tokenRates(tokens, tokActiveMs);
  const priced = totalCostUsd > 0 || totalTokens === 0;
  return {
    passedTrials, totalTrials, totalCases, totalCostUsd,
    timeoutTrials: list.reduce((s, c) => s + c.cell.timeoutTrials, 0),
    passRate: totalTrials ? round(passedTrials / totalTrials) : 0,
    meanScore: scores.length ? round(scores.reduce((s, n) => s + n, 0) / scores.length) : null,
    medianScore: allTrialScores.length ? round(median(allTrialScores)) : null,
    medianActiveMs: list.length ? Math.round(median(list.map((c) => c.cell.medianActiveMs))) : 0,
    p95ActiveLatencyMs: allTrialLatencies.length ? Math.round(percentile(allTrialLatencies, 95)) : null,
    costPerTaskUsd: priced && totalTrials ? round(totalCostUsd / totalTrials, 6) : null,
    tokensPerActiveSec, cacheHitRate,
  };
}

function buildModelSummary(
  modelKey: string, picks: Map<string, Candidate>, trackSuites: Suite[], latestVerBySuite: Map<string, number>,
  humanRating: ModelRatingResult | undefined, judgeSignal: TasteAlignedJudgeSignal | null, freshOnly: boolean,
): { row: LeaderboardModelRow; entry: LeaderboardEntry } {
  const list = [...picks.values()];
  const agg = aggregateCandidateMetrics(list);
  const suiteRecord: Record<string, LeaderboardSuiteCell> = {};
  const allCells: LeaderboardSuiteCell[] = [];
  for (const s of trackSuites) {
    const picked = picks.get(s.id);
    if (picked) { suiteRecord[s.id] = picked.cell; allCells.push(picked.cell); }
    else if (!freshOnly) allCells.push(missingCell(s, latestVerBySuite.get(s.id) ?? 1));
  }
  const freshnessSummary: FreshnessSummary = {
    current: allCells.filter((c) => c.freshness === 'current').length,
    stale: allCells.filter((c) => c.freshness === 'stale').length,
    missing: allCells.filter((c) => c.freshness === 'missing').length,
    total: allCells.length,
  };
  const pref = preferencePillarOf(humanRating);
  const totalSuites = trackSuites.length;
  const correctness: CorrectnessPillar = {
    passRate: agg.passRate, meanScore: agg.meanScore, medianScore: agg.medianScore,
    suiteCoverage: { coveredSuites: list.length, totalSuites, coverageRate: totalSuites ? round(list.length / totalSuites) : 0 },
    trials: agg.totalTrials, cases: agg.totalCases,
  };
  const systems: SystemsPillar = {
    medianActiveLatencyMs: list.length ? agg.medianActiveMs : null, p95ActiveLatencyMs: agg.p95ActiveLatencyMs,
    tokensPerActiveSec: agg.tokensPerActiveSec, cacheHitRate: agg.cacheHitRate,
    timeoutTrials: agg.timeoutTrials, timeoutRate: agg.totalTrials ? round(agg.timeoutTrials / agg.totalTrials) : 0,
    costPerTaskUsd: agg.costPerTaskUsd,
  };
  const entry: LeaderboardEntry = {
    modelId: modelKey, displayName: modelKey, correctness, systems, preference: pref,
    tasteAlignedJudge: judgeSignal, pareto: { isParetoOptimal: true, dominatedBy: [] },
    freshnessSummary, suites: freshOnly ? allCells.filter((c) => c.freshness === 'current') : allCells,
  };
  const row: LeaderboardModelRow = {
    rank: 0, modelKey, modelLabel: modelKey, suitesCovered: list.length, totalSuites,
    passedTrials: agg.passedTrials, totalTrials: agg.totalTrials, passRate: agg.passRate, meanScore: agg.meanScore,
    medianActiveMs: agg.medianActiveMs, totalCostUsd: agg.totalCostUsd, costPerTaskUsd: agg.costPerTaskUsd,
    tokensPerActiveSec: agg.tokensPerActiveSec, cacheHitRate: agg.cacheHitRate, timeoutTrials: agg.timeoutTrials,
    humanWins: pref.wins, humanTies: pref.ties, humanLosses: pref.losses, abWinRate: abWinRateOf(pref.wins, pref.ties, pref.losses),
    paretoCost: false, paretoSpeed: false, suites: suiteRecord,
  };
  return { row, entry };
}

function compareByCorrectness(a: LeaderboardEntry, b: LeaderboardEntry, totalSuites: number): number {
  const majorTier = (e: LeaderboardEntry) => (totalSuites <= 1 || e.correctness.suiteCoverage.coveredSuites * 2 >= totalSuites ? 1 : 0);
  return majorTier(b) - majorTier(a) || b.correctness.passRate - a.correctness.passRate || (b.correctness.meanScore ?? -1) - (a.correctness.meanScore ?? -1)
    || b.correctness.suiteCoverage.coveredSuites - a.correctness.suiteCoverage.coveredSuites
    || (a.systems.medianActiveLatencyMs ?? Infinity) - (b.systems.medianActiveLatencyMs ?? Infinity);
}

function sortEntries(entries: LeaderboardEntry[], sortBy: LeaderboardSortBy, totalSuites: number): void {
  if (sortBy === 'none') return;
  entries.sort((a, b) => {
    if (sortBy === 'systems') return (a.systems.medianActiveLatencyMs ?? Infinity) - (b.systems.medianActiveLatencyMs ?? Infinity) || b.correctness.passRate - a.correctness.passRate;
    if (sortBy === 'preference') return Number(b.preference.rating != null) - Number(a.preference.rating != null) || (b.preference.rating ?? -Infinity) - (a.preference.rating ?? -Infinity) || b.correctness.passRate - a.correctness.passRate;
    return compareByCorrectness(a, b, totalSuites);
  });
}

function resolveLatestVersions(trackSuites: Suite[], finishedRuns: EvalRun[], overrides?: Map<string, number>): Map<string, number> {
  const maxRunVer = new Map<string, number>();
  for (const r of finishedRuns) maxRunVer.set(r.datasetId, Math.max(maxRunVer.get(r.datasetId) ?? 1, r.datasetVersion));
  return new Map(trackSuites.map((s) => [s.id, Math.max(1, overrides?.get(s.datasetId) ?? maxRunVer.get(s.datasetId) ?? (typeof s.datasetVersion === 'number' ? s.datasetVersion : 1))]));
}

function selectPicksByModel(finishedRuns: EvalRun[], trackSuites: Suite[], trialsByRun: Map<string, EvalTrial[]>, latestVerBySuite: Map<string, number>, mode: LeaderboardMode, freshOnly: boolean) {
  const picksByModel = new Map<string, Map<string, Candidate>>();
  for (const run of finishedRuns) {
    const matched = run.suiteId ? trackSuites.filter((s) => s.id === run.suiteId) : trackSuites.filter((s) => s.datasetId === run.datasetId);
    if (!matched.length) continue;
    const mk = primaryModelKey(run.subject);
    const perSuite = picksByModel.get(mk) ?? new Map<string, Candidate>();
    for (const s of matched) {
      const latestVer = latestVerBySuite.get(s.id) ?? 1;
      if (freshOnly && run.datasetVersion < latestVer) continue;
      const cand = buildCandidate(run, trialsByRun.get(run.id) ?? [], s.id, latestVer);
      if (cand && (!perSuite.has(s.id) || isBetter(cand, perSuite.get(s.id)!, mode))) perSuite.set(s.id, cand);
    }
    if (perSuite.size > 0) picksByModel.set(mk, perSuite);
  }
  return picksByModel;
}

export type LeaderboardOptions = {
  track?: EvalTrack; mode?: LeaderboardMode; suiteId?: string; matrixId?: string; datasetId?: string;
  sortBy?: LeaderboardSortBy; includeUnrated?: boolean; freshOnly?: boolean;
  /** When false (default) and activeModels is non-empty, retired/unconfigured models are omitted from leaderboard rows. */
  includeRetired?: boolean;
  latestVersionByDataset?: Map<string, number>;
  /** Active configured candidate model keys (`provider/modelId`); scopes default rows and freshnessSummary to hosted models. */
  activeModels?: ReadonlySet<string>;
  now?: () => Date;
};

function applyConfiguredFreshness(entries: LeaderboardEntry[], active?: ReadonlySet<string>): FreshnessSummary {
  if (active) for (const e of entries) e.configured = active.has(e.modelId);
  return (active ? entries.filter((e) => e.configured !== false) : entries).reduce<FreshnessSummary>(
    (a, e) => ({ current: a.current + e.freshnessSummary.current, stale: a.stale + e.freshnessSummary.stale, missing: a.missing + e.freshnessSummary.missing, total: a.total + e.freshnessSummary.total }),
    { current: 0, stale: 0, missing: 0, total: 0 },
  );
}

/** Builds the 3-pillar cross-suite leaderboard with Bradley-Terry ratings, separate judge signal, and suite freshness. */
export function buildLeaderboard(allSuites: Suite[], allRuns: EvalRun[], trialsByRun: Map<string, EvalTrial[]>, prefs: AbPreference[], opts: LeaderboardOptions = {}): LeaderboardSummary {
  const [track, mode, sortBy] = [opts.track ?? 'agent', opts.mode ?? 'latest', opts.sortBy ?? 'correctness'] as const;
  const [includeUnrated, freshOnly, includeRetired] = [opts.includeUnrated ?? true, opts.freshOnly ?? false, opts.includeRetired ?? false];
  const active = opts.activeModels?.size ? opts.activeModels : undefined;
  const trackSuites = allSuites
    .filter((s) => s.track === track && (!opts.suiteId || s.id === opts.suiteId) && (!opts.datasetId || s.datasetId === opts.datasetId))
    .sort((a, b) => a.name.localeCompare(b.name));
  const finishedRuns = allRuns.filter((r) => r.track === track && (r.status === 'completed' || r.status === 'failed') && (!opts.matrixId || r.matrixId === opts.matrixId) && (!opts.datasetId || r.datasetId === opts.datasetId));
  const runModel = new Map(finishedRuns.map((r) => [r.id, primaryModelKey(r.subject)]));
  const latestVerBySuite = resolveLatestVersions(trackSuites, finishedRuns, opts.latestVersionByDataset);
  const picksByModel = selectPicksByModel(finishedRuns, trackSuites, trialsByRun, latestVerBySuite, mode, freshOnly);

  const datasetIds = new Set(trackSuites.map((s) => s.datasetId));
  const scopedPrefs = opts.suiteId || opts.datasetId ? prefs.filter((p) => datasetIds.has(p.datasetId)) : prefs;
  const humanOnly = dedupeAbPreferences(scopedPrefs.filter((p) => (p.source ?? 'human') === 'human'));
  const tasteJudgeOnly = scopedPrefs.filter((p) => p.source === 'llm' && p.tasteProfileVersion != null);
  const humanRatings = computeBradleyTerryRatings(buildComparisons(humanOnly, runModel), MIN_VOTES_FOR_RATING);
  const judgeRatings = computeBradleyTerryRatings(buildComparisons(tasteJudgeOnly, runModel), MIN_VOTES_FOR_RATING);

  const built = [...picksByModel.entries()].map(([mk, picks]) =>
    buildModelSummary(mk, picks, trackSuites, latestVerBySuite, humanRatings.get(mk), judgeSignalOf(mk, judgeRatings.get(mk), tasteJudgeOnly, runModel), freshOnly),
  );
  const entries = built.map((b) => b.entry).filter((e) => (includeUnrated || !e.preference.provisional) && (includeRetired || !active || active.has(e.modelId)));
  const freshnessSummary = applyConfiguredFreshness(entries, active);
  sortEntries(entries, sortBy, trackSuites.length);
  for (const e of entries) {
    const dom = entries.filter((o) => o.modelId !== e.modelId && dominatesOnPillars(o, e)).map((o) => o.modelId);
    e.pareto = { isParetoOptimal: dom.length === 0, dominatedBy: dom };
  }
  const entryOrder = new Map(entries.map((e, i) => [e.modelId, i]));
  const rows = built.filter((b) => entryOrder.has(b.row.modelKey)).map((b) => b.row).sort((a, b) => (entryOrder.get(a.modelKey) ?? 0) - (entryOrder.get(b.modelKey) ?? 0));
  for (const [i, r] of rows.entries()) {
    r.rank = i + 1;
    r.paretoCost = !isDominatedLegacy(r, rows, (x) => x.costPerTaskUsd);
    r.paretoSpeed = !isDominatedLegacy(r, rows, (x) => (x.medianActiveMs > 0 ? x.medianActiveMs : null));
  }
  return {
    track, mode, minVotesForRating: MIN_VOTES_FOR_RATING, entries, freshnessSummary, freshOnly,
    computedAt: (opts.now?.() ?? new Date()).toISOString(),
    latestDatasetVersions: trackSuites.map((s) => ({ suiteId: s.id, datasetId: s.datasetId, latestDatasetVersion: latestVerBySuite.get(s.id) ?? 1 })),
    suites: trackSuites.map((s) => ({ suiteId: s.id, name: s.name, track: s.track, datasetId: s.datasetId, latestDatasetVersion: latestVerBySuite.get(s.id) ?? 1, baselineRunId: s.baselineRunId ?? null })),
    models: rows,
    preferencesCount: prefs.filter((p) => (p.source ?? 'human') === 'human' && datasetIds.has(p.datasetId)).length,
  };
}
