import { apiFetch, json } from '../../api.ts';

export type EvalTrack = 'agent' | 'judge';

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
  totalTrials: number;
  completedTrials: number;
  failedTrials: number;
  passedTrials: number;
  runningTrials: number;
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
    baselineCi: [number, number] | null;
    candidateCi: [number, number] | null;
    mcnemarP: number | null;
    discordant: { regressed: number; improved: number };
    significant: boolean;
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

export type DeploymentModelRow = { provider: string; modelId: string; contextWindow?: number; rate?: ModelRate };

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

const post = <T>(path: string, body: unknown) =>
  apiFetch(`apps/eval${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => json<T>(r));

const patch = <T>(path: string, body: unknown) =>
  apiFetch(`apps/eval${path}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => json<T>(r));

const put = <T>(path: string, body: unknown) =>
  apiFetch(`apps/eval${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => json<T>(r));

export const listDatasets = (track?: EvalTrack) =>
  apiFetch(`apps/eval/datasets${track ? `?track=${track}` : ''}`).then((r) => json<{ datasets: Dataset[] }>(r)).then((d) => d.datasets);

export const createDataset = (body: { name: string; track: EvalTrack; description: string }) => post<Dataset>('/datasets', body);
export const getDatasetVersions = (id: string) => apiFetch(`apps/eval/datasets/${encodeURIComponent(id)}/versions`).then((r) => json<{ versions: DatasetVersion[]; drafts: EvalCase[] }>(r));
export const pinDatasetVersion = (id: string, note: string) => post<DatasetVersion>(`/datasets/${encodeURIComponent(id)}/versions`, { note });
export const captureCase = (body: { datasetId: string; sessionKey: string; artifactKind?: string; title?: string }) => post<EvalCase>('/cases/capture', body);
export const patchCase = (hash: string, body: { labels?: Record<string, unknown>; title?: string }) => patch<EvalCase>(`/cases/${encodeURIComponent(hash)}`, body);

export const listRuns = (opts?: { track?: EvalTrack; baselineOnly?: boolean }) => {
  const qs = new URLSearchParams({ ...(opts?.track && { track: opts.track }), ...(opts?.baselineOnly && { baselineOnly: 'true' }) }).toString();
  return apiFetch(`apps/eval/runs${qs ? `?${qs}` : ''}`).then((r) => json<{ runs: EvalRun[] }>(r)).then((d) => d.runs);
};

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
export type BlindVoteWinner = 'a' | 'b' | 'tie';
export type AbPreference = { id: string; datasetId: string; caseId: string; leftRunId: string; rightRunId: string; winner: AbWinner; blind: boolean; note?: string };
export type AbTally = { wins: number; ties: number; losses: number; total: number; winRate: number | null };
export type AbAgreement = { overlap: number; exactMatches: number; exactRate: number | null; directionalOverlap: number; directionalMatches: number; directionalRate: number | null };
export type ConfusionMatrix = Record<AbWinner, Record<AbWinner, number>>;
export type AgreementMetrics = {
  pairedCount: number;
  humanCount: number;
  llmCount: number;
  observedAgreement: number | null;
  expectedAgreement: number | null;
  kappa: number | null;
  confusionMatrix: ConfusionMatrix;
};
export type ComparisonAgreement = AgreementMetrics & {
  comparisonId?: string;
  leftRunId?: string;
  rightRunId?: string;
  byJudge: Record<string, AgreementMetrics>;
};
export type AbSourceBreakdown = { human: AbTally; llm: AbTally; agreement?: AbAgreement; judges: Array<AbTally & { judgeModel: string; positionSplits: number }> };
export type BlindRevealIdentity = { runId: string; runName: string; modelLabel: string; role: 'baseline' | 'candidate' };
export type BlindPairItem = { pairToken: string; caseId: string; title: string; positionA: BlindSlotPayload; positionB: BlindSlotPayload; alreadyVoted?: boolean };
export type BlindQueueResponse = { comparisonId: string; datasetId: string; totalCases: number; votedCases: number; items: BlindPairItem[]; abBySource: AbSourceBreakdown };
export type BlindVoteReveal = { preference: AbPreference; revealed: { positionA: BlindRevealIdentity; positionB: BlindRevealIdentity; winnerRunId: string | null; winnerName: string | null; winnerModelLabel: string | null }; abBySource: AbSourceBreakdown; agreement?: AbAgreement };
export type AbJudgeRunReport = {
  judgeModel: string; evaluated: number; skipped: number; errors: number;
  winsLeft: number; winsRight: number; ties: number; positionSplits: number; winRateRight: number | null;
};

export type DashboardArm = {
  runId: string; name: string; modelLabel: string; isBaseline: boolean;
  passRate: number; meanScore: number | null; passedTrials: number; totalTrials: number;
  costPerTaskUsd: number | null; costPerPassedTaskUsd: number | null;
  medianActiveMs: number; p90ActiveMs: number; activeMsPerPassedTask: number | null;
  totalWallMs?: number; medianWallMs?: number; p90WallMs?: number;
  meanTurns?: number; timeoutTrials?: number;
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number };
  totalTokens?: number;
  cacheHitRate: number | null; tokensPerActiveSec: number | null;
  humanWins: number; humanLosses: number; humanTies: number; abWinRate?: number | null;
  paretoCost: boolean; paretoSpeed: boolean;
};

export type DashboardCaseRow = {
  caseId: string; title: string;
  cells: Record<string, { passed: boolean | null; activeMs: number; costUsd: number }>;
};

export type DashboardSummary = { warnings?: string[]; arms: DashboardArm[]; cases: DashboardCaseRow[]; preferencesCount: number };

export type LeaderboardMode = 'latest' | 'best';

export type LeaderboardCell = {
  runId: string; runName: string; passRate: number; meanScore: number | null;
  passedTrials: number; totalTrials: number; medianActiveMs: number;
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
  track: EvalTrack; mode: LeaderboardMode;
  suites: Array<{ suiteId: string; name: string }>;
  models: LeaderboardRow[];
};

export const getEvalSession = (key: string) => apiFetch(`apps/eval/sessions/${encodeURIComponent(key)}`).then((r) => json<EvalSessionRecord>(r));

export const getDashboard = (opts?: { datasetId?: string; suiteId?: string; track?: EvalTrack }) => {
  const qs = new URLSearchParams({ ...(opts?.datasetId && { datasetId: opts.datasetId }), ...(opts?.suiteId && { suiteId: opts.suiteId }), ...(opts?.track && { track: opts.track }) }).toString();
  return apiFetch(`apps/eval/dashboard${qs ? `?${qs}` : ''}`).then((r) => json<DashboardSummary>(r));
};

export const getLeaderboard = (opts?: { track?: EvalTrack; mode?: LeaderboardMode }) => {
  const qs = new URLSearchParams({ ...(opts?.track && { track: opts.track }), ...(opts?.mode && { mode: opts.mode }) }).toString();
  return apiFetch(`apps/eval/leaderboard${qs ? `?${qs}` : ''}`).then((r) => json<LeaderboardSummary>(r));
};

export const startMatrix = (body: { suiteId?: string; datasetId?: string; track?: EvalTrack; namePrefix?: string; repeat?: number; arms: Array<{ label: string; subject: Record<string, unknown> }> }) =>
  post<{ matrixId?: string; runs: EvalRun[] }>('/matrix', body);

export const savePreference = (body: { datasetId: string; caseId: string; leftRunId: string; rightRunId: string; winner: AbWinner; note?: string; blind?: boolean }) =>
  post<AbPreference>('/preferences', body);

export const getBlindQueue = (comparisonId: string, unvotedOnly = false) =>
  apiFetch(`apps/eval/comparisons/${encodeURIComponent(comparisonId)}/blind-queue${unvotedOnly ? '?unvotedOnly=true' : ''}`).then((r) => json<BlindQueueResponse>(r));

export const getComparisonAgreement = (comparisonId: string) =>
  apiFetch(`apps/eval/comparisons/${encodeURIComponent(comparisonId)}/agreement`).then((r) => json<ComparisonAgreement>(r));

export const submitBlindVote = (body: { pairToken: string; winner: BlindVoteWinner; note?: string }) =>
  post<BlindVoteReveal>('/ab/blind-vote', body);

export const runBlindAb = (body: { leftRunId: string; rightRunId: string; judgeModel: { provider: string; modelId: string }; maxCases?: number }) =>
  post<AbJudgeRunReport>('/ab', body);

export const listModelsAndRates = () => apiFetch('apps/eval/models').then((r) => json<{ models: DeploymentModelRow[]; rates: ModelRate[] }>(r));
export const saveModelRate = (r: ModelRate) => put<ModelRate>(`/rates/${encodeURIComponent(r.provider)}/${encodeURIComponent(r.modelId)}`, r);
export const listSuites = () => apiFetch('apps/eval/suites').then((r) => json<{ suites: EvalSuite[] }>(r)).then((d) => d.suites);
export const createSuite = (body: { name: string; track: EvalTrack; datasetId: string; defaultRepeat: number; environment?: { networkMode: string; sleeperMode?: string; timeoutMs?: number } }) => post<EvalSuite>('/suites', body);
export const runSuite = (id: string, body: { name?: string; subject: Record<string, unknown>; repeat?: number }) => post<EvalRun>(`/suites/${encodeURIComponent(id)}/run`, body);
