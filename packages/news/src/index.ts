export { AdapterError, fetchSourceCandidates, matchGlob, type AdapterOptions } from './adapters.ts';
export { createNewsApp, newsSettingsProblems, type NewsApp, type NewsAppOverrides } from './app.ts';
export { exclusionReason, groupFilterTarget, mergeCandidateGroups, muteReason, preFilterReason, type CandidateGroup, type FilterTarget } from './curator.ts';
export { candidateDedupeKey, decodeCursor, encodeCursor, openNewsDb, type NewsDb } from './db.ts';
export { manifest } from './manifest.ts';
export { NEWS_REPORT_KIND, NEWS_REPORT_PATH, newsReportKind } from './report.ts';
export { createNewsRouter, type NewsRouterDeps } from './routes.ts';
export { createNewsRunner, reportSessionKey, type DispatchRunFn, type NewsRunner, type NewsRunnerDeps } from './runner.ts';
export { NEWS_TOOL_INFOS, newsMcpTools, newsSessionExtensions, type NewsToolDeps } from './tools.ts';
export { validateItemUpdate, validateMuteCreate, validateProfileUpdate, validatePublicHttpsUrl, validateRunCreate, validateSourceConfig, validateSourceCreate, validateSourceUpdate } from './validate.ts';
export { parseFeedXml } from './xml.ts';
export type {
  BatchFailure,
  BatchUpdateResult,
  Category,
  CursorPage,
  DiscoveredItemInput,
  DockerTagsSourceConfig,
  FieldError,
  GitReleasesSourceConfig,
  HuggingFaceSourceConfig,
  InterestProfile,
  InterestProfileUpdate,
  Item,
  ItemDisposition,
  ItemFeedback,
  ItemSourceKind,
  ItemState,
  ItemUpdate,
  MergedSourceRef,
  Mute,
  MuteCreate,
  MuteScope,
  NewsReportArtifact,
  PollCandidatesResult,
  PolledCandidateGroup,
  PublishDecisionInput,
  PublishReportInput,
  PublishReportResult,
  RawCandidate,
  Report,
  RssSourceConfig,
  Run,
  RunCreate,
  RunPhase,
  RunSourceError,
  RunStatus,
  RunTrigger,
  Source,
  SourceConfig,
  SourceCreate,
  SourceError,
  SourceHealth,
  SourceKind,
  SourcePollResult,
  SourceStatus,
  SourceTestResult,
  SourceUpdate,
  StagedCandidate,
  Summary,
  SyncStatus,
} from './types.ts';
