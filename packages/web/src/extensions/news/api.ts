import { apiFetch, json } from '../../api.ts';

export type SourceKind = 'rss' | 'huggingface' | 'git_releases' | 'docker_tags';
export type ItemFeedback = 'none' | 'thumbs_up' | 'thumbs_down';

export interface Source {
  id: string;
  kind: SourceKind;
  name: string;
  status: 'active' | 'paused';
  config: Record<string, unknown>;
  lastPolledAt: string | null;
  sync: { status: 'never_polled' | 'ok' | 'degraded' | 'error'; lastError: { code: string; message: string } | null };
  itemCount: number;
}

export interface SourceTestResult {
  valid: boolean;
  message: string | null;
  itemCount: number | null;
}

export interface SourcePollResult {
  newCandidateCount: number;
  error: { code: string; message: string } | null;
}

export interface Category {
  id: string;
  name: string;
  guidance?: string | null;
  enabled: boolean;
}

export interface InterestProfile {
  id: string;
  interests: string[];
  exclusions: string[];
  categories: Category[];
  updatedAt: string;
}

export interface Run {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'partially_completed' | 'failed';
  triggeredBy: 'manual' | 'automations';
  sourcesChecked: number;
  discoveredCount: number;
  newCandidateCount: number;
  keptCount: number;
  filteredCount: number;
  reportId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  error: { code: string; message: string } | null;
  phase: 'polling' | 'curating' | 'publishing' | null;
  sourceErrors: Array<{ sourceId: string; sourceName: string | null; error: { code: string; message: string } }>;
}

export interface Report {
  id: string;
  version: number;
  runId: string;
  title: string;
  summary: string;
  generatedAt: string;
  keptCount: number;
  filteredCount: number;
  sourcesChecked: number;
}

export interface NewsItem {
  id: string;
  disposition: 'curated' | 'filtered';
  state: 'unread' | 'read' | 'dismissed';
  saved: boolean;
  categoryId: string | null;
  title: string;
  summary: string | null;
  whyItMatters: string | null;
  skipRationale: string | null;
  url: string;
  sourceId: string;
  sourceKind: SourceKind;
  sourceName: string | null;
  mergedFrom: Array<{ sourceId: string; url: string; sourceName: string | null; sourceKind: SourceKind }>;
  publishedAt: string | null;
  discoveredAt: string;
  feedback: ItemFeedback;
}

export interface Mute {
  id: string;
  scope: 'source' | 'author' | 'topic' | 'keyword';
  sourceId: string | null;
  value: string | null;
  reason: string | null;
}

export interface NewsSummary {
  unreadCount: number;
  savedCount: number;
  sourceErrorCount: number;
  lastReportGeneratedAt: string | null;
  automationLabel: string | null;
  nextScheduledRunAt: string | null;
}

export interface NewsReportArtifactData {
  version: number;
  title: string;
  summary: string;
  keptCount: number;
  filteredCount: number;
  sourcesChecked: number;
  items: Array<{ id: string; title: string; url: string; whyItMatters: string | null }>;
}

type Page<T> = { items: T[]; nextCursor: string | null };
const JSON_H = { 'content-type': 'application/json' };

export function parseNewsReportArtifact(content?: string): NewsReportArtifactData | undefined {
  if (!content) return undefined;
  try {
    const p = JSON.parse(content) as NewsReportArtifactData;
    return p && typeof p === 'object' && typeof p.title === 'string' && Array.isArray(p.items) ? p : undefined;
  } catch {
    return undefined;
  }
}

export const getNewsSummary = async (): Promise<NewsSummary> => json(await apiFetch('apps/news/v1/summary'));
export const listNewsSources = async (limit = 100): Promise<Page<Source>> => json(await apiFetch(`apps/news/v1/sources?limit=${limit}`));
export const createNewsSource = async (body: { kind: SourceKind; name: string; config: Record<string, unknown> }): Promise<Source> =>
  json(await apiFetch('apps/news/v1/sources', { method: 'POST', headers: JSON_H, body: JSON.stringify(body) }));
export const updateNewsSource = async (id: string, body: { name?: string; config?: Record<string, unknown> }): Promise<Source> =>
  json(await apiFetch(`apps/news/v1/sources/${encodeURIComponent(id)}`, { method: 'PATCH', headers: JSON_H, body: JSON.stringify(body) }));
export const deleteNewsSource = async (id: string): Promise<void> => {
  const res = await apiFetch(`apps/news/v1/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) await json(res);
};
export const pauseNewsSource = async (id: string): Promise<Source> =>
  json(await apiFetch(`apps/news/v1/sources/${encodeURIComponent(id)}/pause`, { method: 'POST' }));
export const resumeNewsSource = async (id: string): Promise<Source> =>
  json(await apiFetch(`apps/news/v1/sources/${encodeURIComponent(id)}/resume`, { method: 'POST' }));
export const testNewsSourceDraft = async (kind: SourceKind, config: Record<string, unknown>): Promise<SourceTestResult> =>
  json(await apiFetch('apps/news/v1/sources/test', { method: 'POST', headers: JSON_H, body: JSON.stringify({ kind, config }) }));
export const pollNewsSource = async (id: string): Promise<SourcePollResult> =>
  json(await apiFetch(`apps/news/v1/sources/${encodeURIComponent(id)}/poll`, { method: 'POST' }));
export const getInterestProfile = async (): Promise<InterestProfile> => json(await apiFetch('apps/news/v1/interest-profile'));
export const replaceInterestProfile = async (body: Pick<InterestProfile, 'interests' | 'exclusions' | 'categories'>): Promise<InterestProfile> =>
  json(await apiFetch('apps/news/v1/interest-profile', { method: 'PUT', headers: JSON_H, body: JSON.stringify(body) }));
export const startNewsRun = async (body: { forceAllSources?: boolean } = { forceAllSources: true }): Promise<Run> =>
  json(await apiFetch('apps/news/v1/runs', { method: 'POST', headers: JSON_H, body: JSON.stringify(body) }));
export const listNewsRuns = async (limit = 25): Promise<Page<Run>> => json(await apiFetch(`apps/news/v1/runs?limit=${limit}`));
export const getNewsRun = async (id: string): Promise<Run> => json(await apiFetch(`apps/news/v1/runs/${encodeURIComponent(id)}`));
export const listNewsReports = async (limit = 25): Promise<Page<Report>> => json(await apiFetch(`apps/news/v1/reports?limit=${limit}`));
export const listNewsItems = async (params: { reportId?: string; limit?: number } = {}): Promise<Page<NewsItem>> => {
  const qs = new URLSearchParams({ limit: String(params.limit ?? 100) });
  if (params.reportId) qs.set('reportId', params.reportId);
  return json(await apiFetch(`apps/news/v1/items?${qs}`));
};
export const listFilteredNewsItems = async (reportId?: string): Promise<Page<NewsItem>> => {
  const qs = new URLSearchParams({ limit: '100' });
  if (reportId) qs.set('reportId', reportId);
  return json(await apiFetch(`apps/news/v1/filtered-items?${qs}`));
};
export const updateNewsItem = async (id: string, body: { state?: NewsItem['state']; saved?: boolean; feedback?: ItemFeedback }): Promise<NewsItem> =>
  json(await apiFetch(`apps/news/v1/items/${encodeURIComponent(id)}`, { method: 'PATCH', headers: JSON_H, body: JSON.stringify(body) }));
export const batchUpdateNewsItems = async (body: { itemIds: string[]; state?: NewsItem['state'] }): Promise<{ updated: NewsItem[] }> =>
  json(await apiFetch('apps/news/v1/items/batch-update', { method: 'POST', headers: JSON_H, body: JSON.stringify(body) }));
export const restoreNewsItem = async (id: string): Promise<NewsItem> =>
  json(await apiFetch(`apps/news/v1/items/${encodeURIComponent(id)}/restore`, { method: 'POST' }));
export const listNewsMutes = async (): Promise<Page<Mute>> => json(await apiFetch('apps/news/v1/mutes?limit=100'));
export const createNewsMute = async (body: { scope: Mute['scope']; sourceId?: string | null; value?: string | null; reason?: string | null }): Promise<Mute> =>
  json(await apiFetch('apps/news/v1/mutes', { method: 'POST', headers: JSON_H, body: JSON.stringify(body) }));
export const deleteNewsMute = async (id: string): Promise<void> => {
  const res = await apiFetch(`apps/news/v1/mutes/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) await json(res);
};
