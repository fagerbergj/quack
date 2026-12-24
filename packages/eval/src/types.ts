import type { JsonObject } from '@earendil-works/pi-durable';
import type { Cause, CheckResult, Verdict as JudgeVerdict } from '@quack/judge';
import type { Outcome } from './decision-only.ts';

export type EvalTrack = 'agent' | 'judge';
export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type TrialStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type ModelRef = { provider: string; modelId: string };
export type ModelParams = { temperature?: number; maxTokens?: number; thinkingLevel?: string };

/** Dollars per 1M tokens for one provider/model pair; `localEquivalent` marks synthetic rates for self-hosted models. */
export type ModelRate = {
  provider: string;
  modelId: string;
  inputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion: number;
  outputPerMillion: number;
  reasoningPerMillion: number;
  localEquivalent?: boolean;
  effectiveFrom?: string;
  updatedAt?: string;
};

export type TokenUsage = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
};

export type TrialMetrics = {
  wallMs: number;
  queueWaitMs: number;
  activeMs: number;
  judgeMs: number;
  turns: number;
  revisions: number;
  requestsByModel: Record<string, number>;
  tokens: TokenUsage;
  estimatedCostUsd: number;
  clefSettled?: number;
  escalated?: number;
  reused?: number;
  outages?: number;
  escalationCauses?: Partial<Record<Cause, number>>;
};

export type ScriptedVerdict = 'approve' | 'stop' | { reject: string };
export type UserScript = { answers?: string[]; verdicts?: ScriptedVerdict[]; fallbackToSuggested?: boolean };

export type WorkspaceFixture = {
  gitBundleBlob?: string;
  baseSha?: string;
  headSha?: string;
  owner?: string;
  repo?: string;
  seedFilesBlob?: string;
};

export type WebSearchDoc = {
  url: string;
  title?: string;
  text: string;
  publishedDate?: string;
  author?: string;
};

export type WebSearchFixture = {
  docs?: WebSearchDoc[];
  corpusBlob?: string;
};

export type AgentFixture = {
  frozenNow?: string;
  workspace?: WorkspaceFixture;
  docs: Record<string, JsonObject>;
  httpCassetteBlob?: string;
  workflowFactsBlob?: string;
  webSearch?: WebSearchFixture;
};

export type AgentLabels = {
  quality?: 'good' | 'bad';
  expectedBlocks?: boolean;
  mustFind?: string[];
  notes?: string;
};

export type CaseProvenance = {
  sourceSessionKey?: string;
  sourceVersion?: number;
  capturedAt: string;
  notes?: string;
};

export type AgentCaseBody = {
  agentKind: string;
  inputs: string[];
  userScript?: UserScript;
  fixture: AgentFixture;
};

export type JudgeVersionInput = {
  version: number;
  content: string;
  evidenceInputsBlob: string;
};

export type JudgeCaseBody = {
  artifactKind: string;
  rubricName?: string;
  versions: JudgeVersionInput[];
  checks?: string[];
  units?: string[];
};

export type JudgeUnitLabel = { flag: boolean; note?: string };
export type JudgeLabels = {
  expectedPassed?: boolean;
  units?: Record<string, JudgeUnitLabel>;
  notes?: string;
};

export type EvalCase = {
  hash: string;
  id: string;
  datasetId: string;
  track: EvalTrack;
  title: string;
  tags: string[];
  body: AgentCaseBody | JudgeCaseBody;
  labels: AgentLabels | JudgeLabels;
  provenance: CaseProvenance;
  draft: boolean;
  createdAt: string;
};

export type Dataset = {
  id: string;
  name: string;
  track: EvalTrack;
  description: string;
  latestVersion: number;
  draftCount: number;
  createdAt: string;
  updatedAt: string;
};

export type DatasetVersion = {
  datasetId: string;
  version: number;
  note: string;
  caseHashes: string[];
  createdAt: string;
};

export type EnvironmentProfile = {
  networkMode: 'strict-offline' | 'record' | 'live';
  sleeperMode?: 'pinned-facts';
  timeoutMs?: number;
  retainSessionDays?: number;
};

export type AgentSubject = {
  track: 'agent';
  agent: string;
  agentVersion?: number;
  model?: ModelRef & { params?: ModelParams };
  promptOverride?: string;
  configPatch?: JsonObject;
  inLoopJudge?: { enabled?: boolean; maxRevisions?: number; decisionModel?: ModelRef & { maxInputTokens?: number }; judgeModel?: ModelRef };
  workflowOverrides?: { decisionModel?: ModelRef & { maxInputTokens?: number } };
};

export type JudgeSubject = {
  track: 'judge';
  artifactKind: string;
  rubricName?: string;
  checks?: string[];
  judgeModel: ModelRef;
  decisionModel?: (ModelRef & { maxInputTokens?: number }) | null;
  reuse?: boolean;
  decisionOnly?: boolean;
};

export type EvalSubject = AgentSubject | JudgeSubject;

export type CriteriaBudgets = {
  maxCostUsd?: number;
  maxActiveMs?: number;
  maxEscalationRate?: number;
  maxRevisions?: number;
};

export type AgentCriteria = {
  track: 'agent';
  artifactKind?: string;
  rubricVersion?: number;
  evaluatorModels?: { judgeModel: ModelRef; decisionModel?: ModelRef & { maxInputTokens?: number } };
  requireDelivered?: boolean;
  requireZeroCodeGatesFailed?: boolean;
  budgets?: CriteriaBudgets;
};

export type JudgeCriteria = {
  track: 'judge';
  maxEscalationRate?: number;
  requireZeroOutages?: boolean;
  minF1?: number;
  budgets?: CriteriaBudgets;
};

export type EvalCriteria = AgentCriteria | JudgeCriteria;

export type Suite = {
  id: string;
  name: string;
  track: EvalTrack;
  datasetId: string;
  datasetVersion: number | 'latest';
  environment?: EnvironmentProfile;
  criteria: EvalCriteria;
  defaultRepeat: number;
  baselineRunId?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type JudgeTrialAssertions = {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  escalationRate: number | null;
  overBudgetChecks: string[];
  decisionOnlyVerdict?: 'pass' | 'fail' | 'open';
  unitOutcomes?: Record<string, Record<string, Outcome>>;
};

export type AgentTrialAssertions = {
  delivered: boolean;
  blocks?: boolean;
  caught?: boolean;
  falseBlock?: boolean;
  codeScores: Record<string, number>;
  finalScore: number | null;
  regraded: boolean;
  recordedCassetteBlob?: string;
};

export type EvalTrial = {
  id: string;
  runId: string;
  caseId: string;
  caseHash: string;
  repeatIndex: number;
  status: TrialStatus;
  sessionKey?: string;
  delivered: unknown[];
  verdict?: JudgeVerdict | null;
  assertions?: AgentTrialAssertions | JudgeTrialAssertions;
  passed: boolean | null;
  metrics: TrialMetrics;
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
};

export type FailureCategory =
  | 'timeout'
  | 'revision_cap'
  | 'code_gate'
  | 'severity_miscalibration'
  | 'unverified_link'
  | 'sandbox_error'
  | 'other';

export type PassRateStats = {
  baselineCi: [number, number] | null;
  candidateCi: [number, number] | null;
  mcnemarP: number | null;
  discordant: { regressed: number; improved: number };
  significant: boolean;
};

export type RunSummary = {
  totalTrials: number;
  completedTrials: number;
  failedTrials: number;
  passedTrials: number;
  passRate: number;
  passAtK?: number;
  passPowerK?: number;
  meanScore: number | null;
  medianActiveMs: number;
  p90ActiveMs: number;
  medianJudgeMs: number;
  totalWallMs?: number;
  medianWallMs?: number;
  p90WallMs?: number;
  tokens?: TokenUsage;
  totalTokens?: number;
  cacheHitRate?: number | null;
  tokensPerActiveSec?: number | null;
  meanTurns?: number;
  timeoutTrials?: number;
  failureCounts?: Partial<Record<FailureCategory, number>>;
  totalCostUsd: number;
  totalRequests: number;
  caught?: number;
  badCases?: number;
  falseBlocks?: number;
  goodCases?: number;
  f1?: number | null;
  escalationRate?: number | null;
  outages?: number;
};

export type RunProgress = {
  totalTrials: number;
  completedTrials: number;
  failedTrials: number;
  passedTrials: number;
  runningTrials: number;
};

export type EvalRun = {
  id: string;
  track: EvalTrack;
  suiteId?: string;
  matrixId?: string;
  name: string;
  status: RunStatus;
  gitSha: string;
  subject: EvalSubject;
  datasetId: string;
  datasetVersion: number;
  environment?: EnvironmentProfile;
  criteria: EvalCriteria;
  repeat: number;
  seed: number;
  isBaseline: boolean;
  baselineTag?: string;
  summary?: RunSummary;
  progress?: RunProgress;
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
};

export type EvalMatrix = {
  matrixId: string;
  name: string;
  track: EvalTrack;
  suiteId?: string;
  datasetId: string;
  datasetVersion: number;
  status: RunStatus;
  runs: EvalRun[];
  createdAt: string;
};

export type CompatibilityWarning = { code: string; message: string };

export type AbTally = { wins: number; ties: number; losses: number; total: number; winRate: number | null };

export type CaseComparison = {
  caseId: string;
  title: string;
  caseHash: string;
  baselinePassRate: number | null;
  candidatePassRate: number | null;
  baselineScore: number | null;
  candidateScore: number | null;
  status: 'regressed' | 'improved' | 'unchanged' | 'flaky' | 'only-baseline' | 'only-candidate';
  baselineSessionKey?: string;
  candidateSessionKey?: string;
  baselineCostUsd: number;
  candidateCostUsd: number;
  baselineActiveMs: number;
  candidateActiveMs: number;
  baselineWallMs?: number;
  candidateWallMs?: number;
  baselineTokens?: number;
  candidateTokens?: number;
  baselineFailure?: FailureCategory | null;
  candidateFailure?: FailureCategory | null;
};

export type CheckComparison = {
  check: string;
  baselineMetRate: number | null;
  candidateMetRate: number | null;
  baselineEscalationRate: number | null;
  candidateEscalationRate: number | null;
  deltaMetRate: number | null;
};

export type ComparisonReport = {
  id: string;
  track: EvalTrack;
  baselineRunId: string;
  candidateRunId: string;
  verdict: 'pass' | 'regression' | 'mixed' | 'improved';
  warnings: CompatibilityWarning[];
  baseline: { id: string; name: string; gitSha: string; subject: EvalSubject; summary: RunSummary };
  candidate: { id: string; name: string; gitSha: string; subject: EvalSubject; summary: RunSummary };
  ab?: AbTally;
  abBySource?: AbSourceBreakdown;
  passRateStats?: PassRateStats;
  deltas: {
    passRate: number;
    meanScore: number | null;
    costUsd: number;
    medianActiveMs: number;
    p90ActiveMs: number;
    totalWallMs?: number;
    medianWallMs?: number;
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheHitRate?: number | null;
    f1: number | null;
    escalationRate: number | null;
  };
  cases: CaseComparison[];
  checks: CheckComparison[];
  createdAt: string;
};

export type RunEvent = {
  type: 'run.started' | 'trial.started' | 'trial.completed' | 'trial.failed' | 'run.completed' | 'run.failed' | 'run.cancelled';
  runId: string;
  trialId?: string;
  completed?: number;
  failed?: number;
  passed?: number;
  total?: number;
  status?: RunStatus | TrialStatus;
  at: string;
};

export type CheckOutcome = CheckResult;

export type AbWinner = 'left' | 'right' | 'tie';
export type AbSource = 'human' | 'llm';
export type AbPositionOutcome = 'left' | 'right' | 'tie' | 'lean_left' | 'lean_right' | 'position_split';
export type AbSlotChoice = 'A' | 'B' | 'TIE';

export type AbPreference = {
  id: string;
  datasetId: string;
  caseId: string;
  leftRunId: string;
  rightRunId: string;
  winner: AbWinner;
  note?: string;
  blind: boolean;
  source?: AbSource;
  judgeModel?: string;
  positionOutcome?: AbPositionOutcome;
  createdAt: string;
};

export type AbAgreement = {
  overlap: number;
  exactMatches: number;
  exactRate: number | null;
  directionalOverlap: number;
  directionalMatches: number;
  directionalRate: number | null;
};

export type AbJudgeTally = AbTally & {
  judgeModel: string;
  positionSplits: number;
};

export type AbSourceBreakdown = {
  human: AbTally;
  llm: AbTally;
  agreement?: AbAgreement;
  judges: AbJudgeTally[];
};

export type BlindVoteWinner = 'a' | 'b' | 'tie';

export type BlindSlotPayload = {
  turns: number;
  outcome: { status: string; reason?: string };
  usage: { input: number; cacheRead: number; output: number };
  artifacts: Record<string, Array<{ version: number; content: string; verdict?: JsonObject | null }>>;
};

export type BlindPairItem = {
  pairToken: string;
  caseId: string;
  title: string;
  positionA: BlindSlotPayload;
  positionB: BlindSlotPayload;
  alreadyVoted?: boolean;
};

export type BlindQueueResponse = {
  comparisonId: string;
  datasetId: string;
  totalCases: number;
  votedCases: number;
  items: BlindPairItem[];
  abBySource: AbSourceBreakdown;
};

export type BlindRevealIdentity = {
  runId: string;
  runName: string;
  modelLabel: string;
  role: 'baseline' | 'candidate';
};

export type BlindVoteReveal = {
  preference: AbPreference;
  revealed: {
    positionA: BlindRevealIdentity;
    positionB: BlindRevealIdentity;
    winnerRunId: string | null;
    winnerName: string | null;
    winnerModelLabel: string | null;
  };
  abBySource: AbSourceBreakdown;
  agreement?: AbAgreement;
};

export type AbJudgeCaseResult = {
  caseId: string;
  title: string;
  status: 'evaluated' | 'skipped' | 'error';
  outcome?: AbPositionOutcome;
  winner?: AbWinner;
  resolver?: string;
  pass1?: AbSlotChoice;
  pass2?: AbSlotChoice;
  reason1?: string;
  reason2?: string;
  preferenceId?: string;
  reason?: string;
};

export type AbJudgeRunReport = {
  datasetId: string;
  leftRunId: string;
  rightRunId: string;
  judgeModel: string;
  decisionModel?: string;
  decisionSettled?: number;
  evaluated: number;
  skipped: number;
  errors: number;
  winsLeft: number;
  winsRight: number;
  ties: number;
  positionSplits: number;
  winRateRight: number | null;
  agreement?: AbAgreement;
  cases: AbJudgeCaseResult[];
};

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

export type AgreementReport = AgreementMetrics & {
  byJudge: Record<string, AgreementMetrics>;
};

export type AbJobStatus = 'running' | 'succeeded' | 'failed';

export type AbJobProgress = {
  total: number;
  completed: number;
  evaluated: number;
  skipped: number;
  errors: number;
};

export type AbJudgeJob = {
  id: string;
  status: AbJobStatus;
  leftRunId: string;
  rightRunId: string;
  judgeModel: string;
  progress: AbJobProgress;
  result?: AbJudgeRunReport;
  error?: string;
  createdAt: string;
  finishedAt?: string;
};

export type PageCursor = { k: string; id: string };

export type IdempotencyRecord = {
  scope: string;
  key: string;
  requestHash: string;
  status: number;
  headers: Record<string, string>;
  body: unknown;
  createdAt: string;
};

export type DashboardArm = {
  runId: string;
  name: string;
  track: EvalTrack;
  datasetId: string;
  datasetVersion: number;
  suiteId?: string;
  modelKey: string;
  modelLabel: string;
  hasPromptOverride: boolean;
  isBaseline: boolean;
  baselineTag?: string;
  gitSha: string;
  createdAt: string;
  passRate: number;
  meanScore: number | null;
  passedTrials: number;
  completedTrials: number;
  failedTrials: number;
  totalTrials: number;
  f1: number | null;
  escalationRate: number | null;
  totalCostUsd: number;
  costPerTaskUsd: number | null;
  costPerPassedTaskUsd: number | null;
  medianActiveMs: number;
  p90ActiveMs: number;
  meanActiveMs: number;
  activeMsPerPassedTask: number | null;
  totalWallMs: number;
  medianWallMs: number;
  p90WallMs: number;
  medianJudgeMs: number;
  meanTurns: number;
  meanRevisions: number;
  timeoutTrials: number;
  failureCounts?: Partial<Record<FailureCategory, number>>;
  tokens: TokenUsage;
  totalTokens: number;
  cacheHitRate: number | null;
  tokensPerActiveSec: number | null;
  humanWins: number;
  humanLosses: number;
  humanTies: number;
  abWinRate: number | null;
  paretoCost: boolean;
  paretoSpeed: boolean;
};

export type DashboardCaseCell = {
  runId: string;
  passed: boolean | null;
  score: number | null;
  activeMs: number;
  costUsd: number;
  sessionKey?: string;
};

export type DashboardCaseRow = {
  caseId: string;
  title: string;
  cells: Record<string, DashboardCaseCell>;
};

export type DashboardSummary = {
  datasetId?: string;
  suiteId?: string;
  track?: EvalTrack;
  warnings: string[];
  arms: DashboardArm[];
  cases: DashboardCaseRow[];
  preferencesCount: number;
};

export type LeaderboardMode = 'latest' | 'best';

export type LeaderboardSuiteCol = {
  suiteId: string;
  name: string;
  track: EvalTrack;
  datasetId: string;
  baselineRunId?: string | null;
};

export type LeaderboardSuiteCell = {
  runId: string;
  runName: string;
  passRate: number;
  meanScore: number | null;
  passedTrials: number;
  totalTrials: number;
  medianActiveMs: number;
  costPerTaskUsd: number | null;
  tokensPerActiveSec: number | null;
  cacheHitRate: number | null;
  timeoutTrials: number;
  createdAt: string;
};

export type LeaderboardModelRow = {
  rank: number;
  modelKey: string;
  modelLabel: string;
  suitesCovered: number;
  totalSuites: number;
  passedTrials: number;
  totalTrials: number;
  passRate: number;
  meanScore: number | null;
  medianActiveMs: number;
  totalCostUsd: number;
  costPerTaskUsd: number | null;
  tokensPerActiveSec: number | null;
  cacheHitRate: number | null;
  timeoutTrials: number;
  humanWins: number;
  humanTies: number;
  humanLosses: number;
  abWinRate: number | null;
  paretoCost: boolean;
  paretoSpeed: boolean;
  suites: Record<string, LeaderboardSuiteCell>;
};

export type LeaderboardSummary = {
  track: EvalTrack;
  mode: LeaderboardMode;
  suites: LeaderboardSuiteCol[];
  models: LeaderboardModelRow[];
  preferencesCount: number;
};
