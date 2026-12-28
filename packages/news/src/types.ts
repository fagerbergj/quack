export type SourceKind = 'rss' | 'huggingface' | 'git_releases' | 'docker_tags';
export type ItemSourceKind = SourceKind | 'web';
export type SourceStatus = 'active' | 'paused';
export type SyncStatus = 'never_polled' | 'ok' | 'degraded' | 'error';
export type RunStatus = 'queued' | 'running' | 'completed' | 'partially_completed' | 'failed';
export type RunTrigger = 'manual' | 'automations';
export type RunPhase = 'polling' | 'curating' | 'publishing';
export type ItemDisposition = 'curated' | 'filtered';
export type ItemState = 'unread' | 'read' | 'dismissed';
export type ItemFeedback = 'none' | 'thumbs_up' | 'thumbs_down';
export type MuteScope = 'source' | 'author' | 'topic' | 'keyword';

export type FieldError = { field: string; message: string; code?: string };
export type SourceError = { code: string; message: string };
export type SourceHealth = { status: SyncStatus; lastAttemptAt: string | null; lastSuccessfulAt: string | null; consecutiveFailures: number; lastError: SourceError | null };

export type RssSourceConfig = { url: string; feedFormat?: 'auto' | 'rss' | 'atom'; maxItemsPerPoll?: number };
export type HuggingFaceSourceConfig = {
  queryType?: 'models' | 'authors' | 'collections'; search?: string; author?: string; modelId?: string;
  fileExtension?: string; filePattern?: string; sort?: 'last_modified' | 'downloads' | 'likes' | 'created_at'; limit?: number;
};
export type GitReleasesSourceConfig = {
  provider: 'github' | 'codeberg'; owner: string; repo: string;
  includeReleases?: boolean; includeTags?: boolean; includePrereleases?: boolean; tagPattern?: string; limit?: number;
};
export type DockerTagsSourceConfig = { registry: 'docker_hub' | 'oci'; repository: string; tagPattern?: string; includeDigestChanges?: boolean; limit?: number };
export type SourceConfig = RssSourceConfig | HuggingFaceSourceConfig | GitReleasesSourceConfig | DockerTagsSourceConfig;

export type Source = {
  id: string; kind: SourceKind; name: string; description: string | null; status: SourceStatus; config: SourceConfig;
  pollIntervalMinutes: number; createdAt: string; updatedAt: string; lastPolledAt: string | null;
  lastSuccessfulPollAt: string | null; sync: SourceHealth; itemCount: number;
};
export type SourceCreate = { kind: SourceKind; name: string; description?: string | null; config: SourceConfig; pollIntervalMinutes?: number };
export type SourceUpdate = { name?: string; description?: string | null; config?: SourceConfig; pollIntervalMinutes?: number };
export type SourceTestResult = {
  sourceId: string | null; valid: boolean; checkedAt: string; latencyMs: number | null;
  itemCount: number | null; latestItemAt: string | null; message: string | null; error: SourceError | null;
};
export type SourcePollResult = { sourceId: string; polledAt: string; discoveredCount: number; newCandidateCount: number; duplicateCount: number; error: SourceError | null };

export type Category = { id: string; name: string; description?: string | null; guidance?: string | null; enabled: boolean };
export type InterestProfile = { id: string; interests: string[]; exclusions: string[]; categories: Category[]; updatedAt: string };
export type InterestProfileUpdate = { interests?: string[]; exclusions?: string[]; categories?: Category[] };

export type RunSourceError = { sourceId: string; sourceName: string | null; error: SourceError };
export type Run = {
  id: string; status: RunStatus; triggeredBy: RunTrigger; automationId: string | null; sourceIds: string[];
  sourcesChecked: number; discoveredCount: number; newCandidateCount: number; keptCount: number; filteredCount: number;
  reportId: string | null; startedAt: string | null; completedAt: string | null; createdAt: string;
  error: SourceError | null; phase: RunPhase | null; sourceErrors: RunSourceError[];
};
export type RunCreate = { sourceIds?: string[]; forceAllSources?: boolean; note?: string | null };

export type Report = {
  id: string; version: number; runId: string; title: string; summary: string; highlights: string[];
  generatedAt: string; publishedAt: string; artifactId: string; artifactVersion: number | null;
  keptCount: number; filteredCount: number; sourcesChecked: number; unreadCount: number; itemIds: string[];
};

export type MergedSourceRef = { sourceId: string; sourceItemId: string | null; url: string; sourceName: string | null; sourceKind: ItemSourceKind };
export type Item = {
  id: string; disposition: ItemDisposition; state: ItemState; saved: boolean; categoryId: string | null;
  title: string; summary: string | null; whyItMatters: string | null; skipRationale: string | null;
  url: string; canonicalUrl: string | null; sourceId: string; sourceKind: ItemSourceKind; sourceName: string | null;
  author: string | null; version: string | null; mergedFrom: MergedSourceRef[]; relevanceScore: number | null;
  reportId: string | null; runId: string; publishedAt: string | null; discoveredAt: string;
  feedback: ItemFeedback; createdAt: string; updatedAt: string;
};
export type ItemUpdate = { state?: ItemState; feedback?: ItemFeedback; saved?: boolean };
export type BatchFailure = { itemId: string; code: string; message?: string };
export type BatchUpdateResult = { updated: Item[]; failed: BatchFailure[] };

export type Mute = { id: string; scope: MuteScope; sourceId: string | null; value: string | null; reason: string | null; createdAt: string };
export type MuteCreate = { scope: MuteScope; sourceId?: string | null; value?: string | null; reason?: string | null };

export type Summary = {
  unreadCount: number; savedCount: number; filteredCount: number; activeSourceCount: number; pausedSourceCount: number;
  sourceErrorCount: number; lastRunId: string | null; lastRunStatus: string | null; lastReportId: string | null;
  lastReportGeneratedAt: string | null; generatedAt: string; automationId: string | null; automationLabel: string | null;
  nextScheduledRunAt: string | null;
};

export type CursorPage<T> = { items: T[]; nextCursor: string | null; limit: number };
export type RawCandidate = {
  sourceItemId: string; title: string; url: string; canonicalUrl?: string | null; summary?: string | null;
  author?: string | null; version?: string | null; publishedAt?: string | null; tags?: string[];
};
export type StagedCandidate = RawCandidate & { id: string; sourceId: string; sourceKind: SourceKind; sourceName: string; dedupeKey: string; discoveredAt: string };

export type PolledCandidateGroup = {
  groupIndex: number; title: string; url: string; sourceId: string; sourceName: string; sourceKind: SourceKind;
  author: string | null; version: string | null; publishedAt: string | null; summary: string | null;
  mergedFrom: MergedSourceRef[]; preFilteredReason: string | null;
};

export type PollCandidatesResult = {
  runId: string; sourcesChecked: number; discoveredCount: number; newCandidateCount: number;
  sourceErrors: RunSourceError[]; groups: PolledCandidateGroup[]; profile: InterestProfile; mutes: Mute[];
  recentFeedback: Array<{ id: string; title: string; feedback: ItemFeedback; categoryId: string | null; sourceName: string | null }>;
};

export type PublishDecisionInput = {
  groupIndex: number; disposition: ItemDisposition; categoryId?: string | null; title?: string;
  summary?: string | null; whyItMatters?: string | null; skipRationale?: string | null; relevanceScore?: number | null;
};

export type DiscoveredItemInput = {
  title: string; url: string; sourceName?: string; categoryId?: string | null; summary?: string | null;
  whyItMatters: string; publishedAt?: string | null; author?: string | null; relevanceScore?: number | null;
};

export type PublishReportInput = {
  runId: string; quiet?: boolean; title?: string; summary?: string; highlights?: string[];
  decisions?: PublishDecisionInput[]; discoveredItems?: DiscoveredItemInput[]; artifactVersion?: number | null;
};

export type PublishReportResult =
  | { ok: true; status: 'published'; runId: string; report: Report; keptCount: number; filteredCount: number; artifact: NewsReportArtifact }
  | { ok: true; status: 'quiet'; runId: string; keptCount: 0; filteredCount: number; runStatus: RunStatus; message: string }
  | { ok: false; error: string };

export type NewsReportArtifact = {
  reportId: string; version: number; runId: string; title: string; summary: string; highlights: string[];
  generatedAt: string; keptCount: number; filteredCount: number; sourcesChecked: number;
  items: Array<{ id: string; title: string; url: string; categoryId: string | null; whyItMatters: string | null; sourceName: string | null; mergedCount: number }>;
};
