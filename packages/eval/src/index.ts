export { manifest } from './manifest.ts';
export { createEvalApp, type EvalApp, type EvalAppDeps } from './app.ts';
export { openEvalStore, hashCase, type EvalStore, type NewCaseInput, type NewRunInput } from './store.ts';
export { openBlobStore, blobDirFor, sha256, isBlobHash, type BlobStore } from './blobs.ts';
export { addTokens, emptyTokens, estimateCost, median, modelKey, percentile, primaryModelKey } from './rates.ts';
export { compareRuns, renderComparisonMarkdown, summarizeRun } from './compare.ts';
export { combineSwappedVerdicts, computeAbAgreement, dedupeAbPreferences, runBlindAbJudge, summarizeAbBySource, type BlindAbDeps, type BlindAbRequest } from './ab-judge.ts';
export { computeAgreement } from './agreement.ts';
export { computeBradleyTerryRatings, deriveArenaWinner } from './bradley-terry.ts';
export { compileTasteGuidance, type TasteSynthesizer } from './taste-profile.ts';
export type { VisualCapture, VisualRenderer } from './visual-render.ts';
export { classifyTrialFailure, computePassRateStats, mcnemarPValue, repeatReliability, summarizeFailures, wilsonInterval } from './stats.ts';
export { buildDashboard, subjectLabel } from './dashboard.ts';
export { buildLeaderboard } from './leaderboard.ts';
export { runJudgeTrial, type JudgeRunnerDeps, type JudgeTrialOutput } from './judge-runner.ts';
export { buildTrialEnv, runAgentTrial, defaultAgentsDir, type AgentRunnerDeps, type AgentTrialOutput, type PreparedAgentRun } from './agent-runner.ts';
export { captureCase, bundleRepoRefs, hydrateDatasetBundles, type CaptureDeps, type CaptureRequest, type HydrateBundlesOptions, type HydrateBundlesResult } from './capture.ts';
export { startVcrServer, type VcrCassette, type VcrEntry, type VcrMode, type VcrServer } from './vcr.ts';
export {
  createLocalEmbedder,
  extractWebSearchDocsFromCassette,
  mergeWebSearchDocs,
  parseWebSearchCorpus,
  startSemanticSearchServer,
  type ExaContentsRequest,
  type ExaSearchRequest,
  type ExaSearchResponse,
  type ExaSearchResult,
  type ExaTextOptions,
  type SemanticSearchOptions,
  type SemanticSearchQueryLog,
  type SemanticSearchServer,
} from './semantic-search.ts';
export { prepareWorkspace, type PreparedWorkspace } from './git-mirror.ts';
export { mirrorRunToLangfuse } from './langfuse-mirror.ts';
export { syncFromUpstream, type SyncRequest, type SyncResult } from './sync.ts';
export { createScheduler, type RunScheduler, type SchedulerOptions, type TrialExecutor } from './scheduler.ts';
export { settingsProblems, type EvalSettings } from './settings.ts';
export type * from './types.ts';

// Shared session/driver/adapter helpers used by extension test suites and the eval service.
export { langfuse, type DatasetItem, type Langfuse, type LangfuseConfig } from './langfuse.ts';
export { asJudged, readSession, type SessionRecord } from './record.ts';
export { adaptersOf, adapterScores, blocksOf, servicesOf, type Blocks, type EvalService, type EvalServices } from './adapters.ts';
export { outcomes, type Outcome } from './decision-only.ts';
export { drive, driveTool, stopChild, untilSettled, type Answered, type Invocation, type Policy, type Settled, type Verdict } from './driver.ts';
