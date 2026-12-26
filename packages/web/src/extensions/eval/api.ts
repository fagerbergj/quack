import { apiFetch, json } from '../../api.ts';

export type EvalTrack = 'agent' | 'judge';
export type Modality = 'ui' | 'prose' | 'code' | 'analysis';
export type TraitModality = 'all' | Modality;
export type Freshness = 'current' | 'stale' | 'missing';

export type Dataset = {
  id: string; name: string; track: EvalTrack; description: string;
  latestVersion: number; draftCount: number; createdAt: string; updatedAt: string;
};

export type DatasetVersion = { datasetId: string; version: number; note: string; caseHashes: string[]; createdAt: string };

export type EvalCase = {
  hash: string; id: string; datasetId: string; track: EvalTrack; title: string;
  tags: string[]; body: Record<string, unknown>; labels: Record<string, unknown>; draft: boolean; createdAt: string;
};

export type RunSummary = {
  totalTrials: number; completedTrials: number; failedTrials: number; passedTrials: number;
  passRate: number; passAtK?: number; passPowerK?: number;
  meanScore: number | null; medianActiveMs: number; p90ActiveMs: number;
  medianJudgeMs: number; totalCostUsd: number; totalRequests: number;
  failureCounts?: Record<string, number>;
  f1?: number | null; escalationRate?: number | null; outages?: number;
};

export type RunProgress = {
  totalTrials: number; completedTrials: number; failedTrials: number; passedTrials: number; runningTrials: number;
};

export type EvalRun = {
  id: string; track: EvalTrack; suiteId?: string; matrixId?: string; name: string; status: string; gitSha: string;
  subject: Record<string, unknown>; datasetId: string; datasetVersion: number;
  repeat: number; isBaseline: boolean; baselineTag?: string; summary?: RunSummary; progress?: RunProgress; createdAt: string;
};

export type ComparisonReport = {
  id: string; track: EvalTrack; baselineRunId: string; candidateRunId: string;
  verdict: 'pass' | 'regression' | 'mixed' | 'improved';
  warnings: Array<{ code: string; message: string }>;
  baseline: { id: string; name: string; gitSha: string; summary: RunSummary };
  candidate: { id: string; name: string; gitSha: string; summary: RunSummary };
  abBySource?: AbSourceBreakdown;
  passRateStats?: {
    baselineCi: [number, number] | null; candidateCi: [number, number] | null;
    mcnemarP: number | null; discordant: { regressed: number; improved: number }; significant: boolean;
  };
  deltas: { passRate: number; meanScore: number | null; costUsd: number; medianActiveMs: number; p90ActiveMs: number; f1: number | null; escalationRate: number | null };
  cases: Array<{
    caseId: string; title: string; status: string;
    baselinePassRate: number | null; candidatePassRate: number | null;
    baselineSessionKey?: string; candidateSessionKey?: string;
    baselineActiveMs: number; candidateActiveMs: number;
    baselineFailure?: string | null; candidateFailure?: string | null;
  }>;
  checks: Array<{ check: string; baselineMetRate: number | null; candidateMetRate: number | null; deltaMetRate: number | null; candidateEscalationRate: number | null }>;
};

export type ModelRate = {
  provider: string; modelId: string;
  inputPerMillion: number; cacheReadPerMillion: number; cacheWritePerMillion: number;
  outputPerMillion: number; reasoningPerMillion: number; localEquivalent?: boolean;
};

export type DeploymentModelRow = { provider: string; modelId: string; api?: string; contextWindow?: number; rate?: ModelRate };

export type EvalTrial = {
  id: string; caseId: string; repeatIndex: number; status: string; passed: boolean | null;
  score?: number | null; failureCategory?: string | null; error?: string | null; sessionKey?: string | null;
  metrics: { wallMs: number; activeMs: number; judgeMs: number; turns: number; estimatedCostUsd: number };
};

export type EvalSuite = {
  id: string; name: string; track: EvalTrack; datasetId: string; datasetVersion: number | 'latest';
  environment?: { networkMode: string; sleeperMode?: string; timeoutMs?: number };
  defaultRepeat: number; baselineRunId?: string | null; createdAt: string;
};

const post = <T>(path: string, body: unknown, headers?: Record<string, string>) =>
  apiFetch(`apps/eval${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then((r) => json<T>(r));

const patch = <T>(path: string, body: unknown) =>
  apiFetch(`apps/eval${path}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => json<T>(r));

const put = <T>(path: string, body: unknown) =>
  apiFetch(`apps/eval${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => json<T>(r));

const del = async (path: string) => {
  const res = await apiFetch(`apps/eval${path}`, { method: 'DELETE' });
  if (!res.ok) await json(res);
};

export const listDatasets = (track?: EvalTrack) =>
  apiFetch(`apps/eval/datasets${track ? `?track=${track}` : ''}`).then((r) => json<{ datasets: Dataset[] }>(r)).then((d) => d.datasets);

export const createDataset = (body: { name: string; track: EvalTrack; description: string }) => post<Dataset>('/datasets', body);
export const getDatasetVersions = (id: string) => apiFetch(`apps/eval/datasets/${encodeURIComponent(id)}/versions`).then((r) => json<{ versions: DatasetVersion[]; drafts: EvalCase[] }>(r));
export const pinDatasetVersion = (id: string, note: string) => post<DatasetVersion>(`/datasets/${encodeURIComponent(id)}/versions`, { note });
export const captureCase = (body: { datasetId: string; sessionKey: string; artifactKind?: string; title?: string }) => post<EvalCase>('/cases/capture', body);
export const patchCase = (hash: string, body: { labels?: Record<string, unknown>; title?: string }) => patch<EvalCase>(`/cases/${encodeURIComponent(hash)}`, body);

const toQuery = (params?: Record<string, string | boolean | undefined>) => {
  const sp = new URLSearchParams();
  if (!params) return '';
  for (const [k, v] of Object.entries(params)) {
    if (v === true) sp.set(k, 'true');
    else if (v === false) sp.set(k, 'false');
    else if (typeof v === 'string' && v) sp.set(k, v);
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
};

export const listRuns = (opts?: { track?: EvalTrack; baselineOnly?: boolean }) =>
  apiFetch(`apps/eval/runs${toQuery({ track: opts?.track, baselineOnly: opts?.baselineOnly || undefined })}`).then((r) => json<{ runs: EvalRun[] }>(r)).then((d) => d.runs);

export const splitModel = (s: string) => {
  const i = s.indexOf('/');
  const provider = i > 0 ? s.slice(0, i).trim() : '';
  const modelId = i > 0 ? s.slice(i + 1).trim() : '';
  return provider && modelId ? { provider, modelId } : undefined;
};

export const startEvalRun = (body: Record<string, unknown>) => post<EvalRun>('/runs', body);
export const listRunTrials = (runId: string) => apiFetch(`apps/eval/runs/${encodeURIComponent(runId)}/trials`).then((r) => json<{ trials: EvalTrial[] }>(r)).then((d) => d.trials);
export const regradeEvalRun = (runId: string, body: { subject?: Record<string, unknown> } = {}) => post<EvalRun>(`/runs/${encodeURIComponent(runId)}/regrade`, body);
export const setRunBaseline = (runId: string, isBaseline: boolean) => post<EvalRun>(`/runs/${encodeURIComponent(runId)}/baseline`, { isBaseline });
export const cancelEvalRun = (runId: string) => post<EvalRun>(`/runs/${encodeURIComponent(runId)}/cancel`, {});
export const compareEvalRuns = (baselineRunId: string, candidateRunId: string) => post<ComparisonReport>('/comparisons', { baselineRunId, candidateRunId });
export const fetchComparisonMarkdown = async (id: string): Promise<string> => {
  const res = await apiFetch(`apps/eval/comparisons/${encodeURIComponent(id)}/markdown`);
  if (!res.ok) await json(res);
  return res.text();
};

export type EvalArtifactVersion = { version: number; content: string; verdict?: { passed: boolean; score: number } | null };
export type BlindSlotPayload = { turns: number; outcome: { status: string; reason?: string }; usage: { input: number; cacheRead: number; output: number }; artifacts: Record<string, EvalArtifactVersion[]> };
export type EvalSessionRecord = BlindSlotPayload & { sessionKey: string };

export type AbWinner = 'left' | 'right' | 'tie';
export type ArenaWinner = 'a' | 'b' | 'tie';
export type AbPreference = {
  id: string; datasetId: string; caseId: string; leftRunId: string; rightRunId: string;
  winner: AbWinner; score?: number | null; why?: string | null; tags?: string[]; blind: boolean; note?: string; createdAt?: string;
};
export type AbTally = { wins: number; ties: number; losses: number; total: number; winRate: number | null };
export type AbAgreement = { overlap: number; exactMatches: number; exactRate: number | null; directionalOverlap: number; directionalMatches: number; directionalRate: number | null };
export type ConfusionMatrix = Record<AbWinner, Record<AbWinner, number>>;
export type AgreementMetrics = {
  pairedCount: number; n?: number; humanCount: number; llmCount: number;
  observedAgreement: number | null; expectedAgreement: number | null; kappa: number | null;
  confusionMatrix: ConfusionMatrix;
};
export type GradedAlignment = {
  n: number; meanAbsoluteDifference: number | null; meanSignedDifference: number | null;
  correlation: number | null; withinDeadZoneRate: number | null;
};
export type TasteComparison = {
  withTaste: AgreementMetrics | null;
  withoutTaste: AgreementMetrics | null;
  deltaKappa: number | null;
  deltaObservedAgreement: number | null;
  withTasteGradedAlignment?: GradedAlignment;
  withoutTasteGradedAlignment?: GradedAlignment;
  tasteProfileVersions?: number[];
};
export type ComparisonAgreement = AgreementMetrics & {
  comparisonId?: string | null; leftRunId?: string | null; rightRunId?: string | null;
  overall?: AgreementMetrics;
  byJudge: Record<string, AgreementMetrics>;
  judges?: Array<{ judgeModel: string; judgeKind: 'llm' | 'classifier'; metrics: AgreementMetrics; gradedAlignment: GradedAlignment }>;
  byModality?: Array<{ modality: Modality; metrics: AgreementMetrics; gradedAlignment: GradedAlignment }>;
  tasteComparison?: TasteComparison;
  computedAt?: string;
};
export type AbSourceBreakdown = { human: AbTally; llm: AbTally; agreement?: AbAgreement; judges: Array<AbTally & { judgeModel: string; positionSplits: number }> };
export type AbJudgeRunReport = {
  judgeModel: string; evaluated: number; skipped: number; errors: number;
  winsLeft: number; winsRight: number; ties: number; positionSplits: number; winRateRight: number | null;
};

export interface BlindArtifact {
  content: string | null;
  sourceUrl: string | null;
  previewUrl: string | null;
  renderModality: 'text' | 'html' | 'a2ui' | 'code';
  kind: 'text' | 'markdown' | 'html' | 'mockup' | 'a2ui' | 'code' | 'analysis';
  artifactKind?: string | null;
  modality?: Modality;
  mediaType?: string;
}
export interface BlindSide {
  artifact: BlindArtifact;
  position: 'a' | 'b';
}
export interface ArenaProgress {
  exhausted: boolean;
  remainingPairs: number;
  votedPairs: number;
  eligiblePairs: number;
  skippedThisSession?: number;
  tieRate?: number | null;
  meanAbsScore?: number | null;
  votesByModality?: Record<string, number>;
  sessionKey?: string | null;
  computedAt?: string;
}
export interface BlindPair {
  exhausted: boolean;
  progress: ArenaProgress;
  sideA?: BlindSide;
  sideB?: BlindSide;
  prompt?: string;
  caseId?: string;
  datasetId?: string;
  expiresAt?: string;
  pairToken?: string;
}
export interface SideStats {
  cacheHitRate: number | null;
  tokensPerActiveSec: number | null;
  latencyMs: number | null;
  rubricScore: number | null;
  passed: boolean;
}
export interface RevealedSide {
  stats: SideStats;
  trialId: string | null;
  runId: string;
  modelId: string;
  position: 'a' | 'b';
}
export interface PostVoteReveal {
  progress: ArenaProgress;
  sideB: RevealedSide;
  sideA: RevealedSide;
  derivedWinner: ArenaWinner;
  score: number;
  preferenceId: string;
}

export interface TasteProfileScope {
  suiteId?: string | null;
  type: 'global' | 'suite';
}
export interface TasteTrait {
  updatedAt: string;
  createdAt: string;
  evidenceVoteIds: string[];
  importance: 'low' | 'medium' | 'high';
  origin: 'synthesized' | 'manual' | 'edited';
  pinned: boolean;
  domains: string[];
  modalities: TraitModality[];
  text: string;
  id: string;
}
export interface TasteProfile {
  traits: TasteTrait[];
  guidance: string;
  lastSynthesizedAt: string | null;
  pendingVoteCount: number;
  basedOnVoteCount: number;
  status: 'fresh' | 'stale';
  version: number;
  scope: TasteProfileScope;
  id: string;
  updatedAt?: string;
  createdAt?: string;
}
export interface TasteRefreshJob {
  updatedAt: string;
  createdAt: string;
  error: string | null;
  resultingVersion: number | null;
  basedOnVoteCount: number | null;
  triggeredBy: 'manual' | 'auto';
  status: 'queued' | 'running' | 'completed' | 'failed';
  scope: TasteProfileScope;
  jobId: string;
}

export type DashboardArm = {
  runId: string; name: string; modelLabel: string; isBaseline: boolean;
  passRate: number; meanScore: number | null; passedTrials: number; totalTrials: number;
  costPerTaskUsd: number | null; costPerPassedTaskUsd: number | null;
  medianActiveMs: number; p90ActiveMs: number; activeMsPerPassedTask: number | null;
  totalWallMs?: number; medianWallMs?: number; p90WallMs?: number;
  meanTurns?: number; timeoutTrials?: number;
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number };
  totalTokens?: number; cacheHitRate: number | null; tokensPerActiveSec: number | null;
  humanWins: number; humanLosses: number; humanTies: number; abWinRate?: number | null;
  paretoCost: boolean; paretoSpeed: boolean;
};

export type DashboardCaseRow = {
  caseId: string; title: string;
  cells: Record<string, { passed: boolean | null; activeMs: number; costUsd: number }>;
};

export type DashboardSummary = { warnings?: string[]; arms: DashboardArm[]; cases: DashboardCaseRow[]; preferencesCount: number };

export type LeaderboardMode = 'latest' | 'best';
export type LeaderboardSortBy = 'correctness' | 'systems' | 'preference' | 'none';
export type FreshnessSummary = { current: number; stale: number; missing: number; total: number };

export type LeaderboardCell = {
  suiteId?: string; datasetId?: string; latestDatasetVersion?: number; evaluatedDatasetVersion?: number | null;
  freshness?: Freshness; runId: string | null; runName?: string; passRate: number | null; meanScore: number | null;
  passedTrials: number; totalTrials: number; trials?: number; medianActiveMs: number;
};

export type LeaderboardEntry = {
  modelId: string; displayName: string | null; configured?: boolean;
  correctness: {
    passRate: number; meanScore: number | null; medianScore?: number | null;
    suiteCoverage: { coveredSuites: number; totalSuites: number; coverageRate: number };
    trials: number; cases?: number;
  };
  systems: {
    medianActiveLatencyMs: number | null; p95ActiveLatencyMs?: number | null;
    tokensPerActiveSec: number | null; cacheHitRate: number | null;
    timeoutTrials: number; timeoutRate: number; costPerTaskUsd: number | null;
  };
  preference: {
    rating: number | null; ratingCi: { low: number; high: number } | null;
    voteCount: number; provisional: boolean; wins: number; ties: number; losses: number;
    winRate: number | null; meanMargin: number | null; ratingMethod: 'bradley-terry';
  };
  tasteAlignedJudge: {
    source: 'automated-judge'; judgeModel: string | null; judgeWinRate: number | null;
    judgeVoteCount: number; meanJudgeScore: number | null; tasteProfileVersion: number | null;
    tasteProfileScope: 'global' | 'suite' | null; judgeRating: number | null;
    judgeRatingCi: { low: number; high: number } | null;
  } | null;
  pareto: { isParetoOptimal: boolean; dominatedBy: string[] };
  freshnessSummary: FreshnessSummary;
  suites: LeaderboardCell[];
};

export type LeaderboardRow = Pick<
  DashboardArm,
  'modelLabel' | 'passRate' | 'meanScore' | 'passedTrials' | 'totalTrials' | 'medianActiveMs' | 'costPerTaskUsd' | 'tokensPerActiveSec' | 'cacheHitRate' | 'humanWins' | 'humanTies' | 'humanLosses' | 'paretoCost' | 'paretoSpeed'
> & {
  rank: number; modelKey: string; suitesCovered: number; totalSuites: number;
  timeoutTrials: number; abWinRate: number | null;
  suites: Record<string, LeaderboardCell>;
};

export type LeaderboardSummary = {
  track: EvalTrack; mode: LeaderboardMode; minVotesForRating?: number;
  entries?: LeaderboardEntry[]; freshnessSummary?: FreshnessSummary;
  latestDatasetVersions?: Array<{ suiteId: string; datasetId: string; latestDatasetVersion: number }>;
  freshOnly?: boolean; computedAt?: string;
  suites: Array<{ suiteId: string; name: string; datasetId?: string; latestDatasetVersion?: number }>;
  models: LeaderboardRow[];
};

export type BaselineRefreshJob = {
  jobId: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  mode: 'stale_and_missing' | 'force_all'; modelKeys: string[]; suiteIds: string[];
  plannedCount: number; skippedCount: number;
  progress: { totalRuns: number; completedRuns: number; failedRuns: number; runningRuns: number; pendingRuns: number };
  spawnedRunIds: string[]; spawnedMatrixIds: string[]; concurrency: number;
  error: string | null; createdAt: string; updatedAt: string; completedAt: string | null;
};

export const getEvalSession = (key: string) => apiFetch(`apps/eval/sessions/${encodeURIComponent(key)}`).then((r) => json<EvalSessionRecord>(r));

export const getDashboard = (opts?: { datasetId?: string; suiteId?: string; track?: EvalTrack }) =>
  apiFetch(`apps/eval/dashboard${toQuery(opts)}`).then((r) => json<DashboardSummary>(r));

export const getLeaderboard = (opts?: { track?: EvalTrack; mode?: LeaderboardMode; suiteId?: string; sortBy?: LeaderboardSortBy; includeUnrated?: boolean; freshOnly?: boolean; includeRetired?: boolean }) =>
  apiFetch(`apps/eval/leaderboard${toQuery({
    track: opts?.track,
    mode: opts?.mode,
    suiteId: opts?.suiteId,
    sortBy: opts?.sortBy,
    includeUnrated: opts?.includeUnrated === false ? false : undefined,
    freshOnly: opts?.freshOnly || undefined,
    includeRetired: opts?.includeRetired || undefined,
  })}`).then((r) => json<LeaderboardSummary>(r));

export const startMatrix = (body: { suiteId?: string; datasetId?: string; track?: EvalTrack; namePrefix?: string; repeat?: number; arms: Array<{ label: string; subject: Record<string, unknown> }> }) =>
  post<{ matrixId?: string; runs: EvalRun[] }>('/matrix', body);

export const savePreference = (body: { datasetId: string; caseId: string; leftRunId: string; rightRunId: string; winner?: AbWinner; score?: number; why?: string; note?: string; tags?: string[]; blind?: boolean }) =>
  post<AbPreference>('/preferences', body);

export const arenaNext = (filter: { suiteId?: string; matrixId?: string; datasetId?: string; comparisonId?: string; runIds?: string[]; modelPool?: string[]; sessionKey?: string; modality?: Modality; includeRetired?: boolean } = {}) =>
  post<BlindPair>('/arena/next', filter);

export const arenaVote = (pairToken: string, body: { score: number; why?: string | null; tags?: string[]; sessionKey?: string; includeRetired?: boolean }, idempotencyKey?: string) =>
  post<PostVoteReveal>(`/arena/${encodeURIComponent(pairToken)}/vote`, body, idempotencyKey ? { 'idempotency-key': idempotencyKey } : undefined);

export const arenaSkip = (pairToken: string, sessionKey?: string, includeRetired?: boolean) =>
  post<{ skipped: boolean; pairToken: string; progress: ArenaProgress }>(`/arena/${encodeURIComponent(pairToken)}/skip`, {
    ...(sessionKey && { sessionKey }),
    ...(includeRetired && { includeRetired: true }),
  });

export const getArenaProgress = (filter?: { suiteId?: string; datasetId?: string; sessionKey?: string; modality?: Modality; includeRetired?: boolean }) =>
  apiFetch(`apps/eval/arena/progress${toQuery(filter)}`).then((r) => json<ArenaProgress>(r));

const getArenaSideSource = (pairToken: string, side: 'a' | 'b') =>
  apiFetch(`apps/eval/arena/${encodeURIComponent(pairToken)}/sides/${side}/source`, { headers: { accept: 'application/json' } })
    .then((r) => json<{ content?: string; url: string }>(r));

export const fetchArenaPairSources = async (pairToken: string): Promise<{ a: string; b: string }> => {
  const [sa, sb] = await Promise.all([getArenaSideSource(pairToken, 'a'), getArenaSideSource(pairToken, 'b')]);
  return { a: sa.content ?? '', b: sb.content ?? '' };
};

export const getTasteProfile = (scope: 'global' | 'suite' = 'global', suiteId?: string) => {
  const qs = new URLSearchParams({ scope, ...(scope === 'suite' && suiteId ? { suiteId } : {}) }).toString();
  return apiFetch(`apps/eval/taste-profile?${qs}`).then((r) => json<TasteProfile>(r));
};

export const createTasteTrait = (body: { text: string; modalities: TraitModality[]; domains?: string[]; pinned?: boolean; importance?: 'low' | 'medium' | 'high'; scope?: TasteProfileScope }) =>
  post<TasteTrait>('/taste-profile/traits', body);

export const updateTasteTrait = (traitId: string, body: { text?: string; modalities?: TraitModality[]; domains?: string[]; pinned?: boolean; importance?: 'low' | 'medium' | 'high' }) =>
  patch<TasteTrait>(`/taste-profile/traits/${encodeURIComponent(traitId)}`, body);

export const deleteTasteTrait = (traitId: string) => del(`/taste-profile/traits/${encodeURIComponent(traitId)}`);

export const getTasteTraitEvidence = (traitId: string) =>
  apiFetch(`apps/eval/taste-profile/traits/${encodeURIComponent(traitId)}/evidence`).then((r) => json<{ traitId: string; data: AbPreference[]; nextCursor: string | null }>(r));

export const refreshTasteProfile = (scope: TasteProfileScope) =>
  post<TasteRefreshJob>('/taste-profile/refresh', { scope, triggeredBy: 'manual' });

export const getTasteRefreshJob = (jobId: string) =>
  apiFetch(`apps/eval/taste-profile/refresh/jobs/${encodeURIComponent(jobId)}`).then((r) => json<TasteRefreshJob>(r));

export const getComparisonAgreement = (comparisonId: string) =>
  apiFetch(`apps/eval/comparisons/${encodeURIComponent(comparisonId)}/agreement`).then((r) => json<ComparisonAgreement>(r));

export const getAgreement = (opts?: { suiteId?: string; datasetId?: string; judgeModel?: string; modality?: Modality }) =>
  apiFetch(`apps/eval/agreement${toQuery(opts)}`).then((r) => json<ComparisonAgreement>(r));

export const runBlindAb = (body: { leftRunId: string; rightRunId: string; judgeModel: { provider: string; modelId: string }; maxCases?: number }) =>
  post<AbJudgeRunReport>('/ab', body);

export const runAbJudgeBatch = (body: Record<string, unknown>) =>
  post<{ jobId?: string; id?: string; status?: string }>('/ab', body);

export const startBaselineRefresh = (body: { modelKeys?: string[]; suiteIds?: string[]; mode: 'stale_and_missing' | 'force_all'; concurrency?: number }) =>
  post<BaselineRefreshJob>('/baseline/refresh', body);

export const getBaselineRefreshJob = (jobId: string) =>
  apiFetch(`apps/eval/baseline/refresh/${encodeURIComponent(jobId)}`).then((r) => json<BaselineRefreshJob>(r));

export const cancelBaselineRefreshJob = (jobId: string) =>
  post<BaselineRefreshJob>(`/baseline/refresh/${encodeURIComponent(jobId)}/cancel`, {});

export const listModelsAndRates = () => apiFetch('apps/eval/models').then((r) => json<{ models: DeploymentModelRow[]; rates: ModelRate[] }>(r));
export const saveModelRate = (r: ModelRate) => put<ModelRate>(`/rates/${encodeURIComponent(r.provider)}/${encodeURIComponent(r.modelId)}`, r);
export const listSuites = () => apiFetch('apps/eval/suites').then((r) => json<{ suites: EvalSuite[] }>(r)).then((d) => d.suites);
export const createSuite = (body: { name: string; track: EvalTrack; datasetId: string; defaultRepeat: number; environment?: { networkMode: string; sleeperMode?: string; timeoutMs?: number } }) => post<EvalSuite>('/suites', body);
export const runSuite = (id: string, body: { name?: string; subject: Record<string, unknown>; repeat?: number }) => post<EvalRun>(`/suites/${encodeURIComponent(id)}/run`, body);
