export { manifest } from './manifest.ts';
export { createEvalApp, type EvalApp, type EvalAppDeps } from './app.ts';
export { openEvalStore, hashCase, type EvalStore, type NewCaseInput, type NewRunInput } from './store.ts';
export { openBlobStore, blobDirFor, sha256, isBlobHash, type BlobStore } from './blobs.ts';
export { addTokens, emptyTokens, estimateCost, median, modelKey, percentile } from './rates.ts';
export { compareRuns, renderComparisonMarkdown, summarizeRun } from './compare.ts';
export { runJudgeTrial, type JudgeRunnerDeps, type JudgeTrialOutput } from './judge-runner.ts';
export { buildTrialEnv, runAgentTrial, defaultAgentsDir, type AgentRunnerDeps, type AgentTrialOutput, type PreparedAgentRun } from './agent-runner.ts';
export { captureCase, bundleRepoRefs, type CaptureDeps, type CaptureRequest } from './capture.ts';
export { startVcrServer, type VcrCassette, type VcrEntry, type VcrMode, type VcrServer } from './vcr.ts';
export { prepareWorkspace, type PreparedWorkspace } from './git-mirror.ts';
export { mirrorRunToLangfuse } from './langfuse-mirror.ts';
export { syncFromUpstream, type SyncRequest, type SyncResult } from './sync.ts';
export { createScheduler, type RunScheduler, type SchedulerOptions, type TrialExecutor } from './scheduler.ts';
export { settingsProblems, type EvalSettings } from './settings.ts';
export type * from './types.ts';

// Preserved helpers used by extension test suites (@quack/contracts, @quack/research, @quack/sleeper).
export { itemFrom, type Label } from './dataset.ts';
export { langfuse, type DatasetItem, type Langfuse, type LangfuseConfig } from './langfuse.ts';
export { asJudged, readSession, type SessionRecord } from './record.ts';
export { candidateAt, replay, type Candidate, type EvalService, type EvalServices, type ItemInput, type ReplayResult } from './replay.ts';
export { publish, scoresOf, summarize, type Blocks } from './report.ts';
export { adaptersOf, adapterScores, blocksOf, servicesOf } from './adapters.ts';
export { countsOf, tally } from './escalation-report.ts';
export { outcomes, type Outcome } from './decision-only.ts';
export { armAt, budget, causesOf, loadArm, packagesTar, replayJudge, table, type Arm, type Case, type Row } from './judge-replay.ts';
export { drive, driveTool, stopChild, untilSettled, type Answered, type Invocation, type Policy, type Settled, type Verdict } from './driver.ts';
export { eachArm, eachItem, type Failure } from './pool.ts';
