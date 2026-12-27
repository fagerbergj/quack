import { createClient } from '../../api.ts';

const api = createClient('apps/news/v1');
const enc = encodeURIComponent;

export type SourceKind = 'rss' | 'huggingface' | 'git_releases' | 'docker_tags';
export type ItemFeedback = 'none' | 'thumbs_up' | 'thumbs_down';

type ApiErr = { code: string; message: string };
type Page<T> = { items: T[]; nextCursor: string | null };

export interface Source {
  id: string; kind: SourceKind; name: string; status: 'active' | 'paused';
  config: Record<string, unknown>; lastPolledAt: string | null;
  sync: { status: 'never_polled' | 'ok' | 'degraded' | 'error'; lastError: ApiErr | null };
  itemCount: number;
}
export interface SourceTestResult { valid: boolean; message: string | null; itemCount: number | null }
export interface SourcePollResult { newCandidateCount: number; error: ApiErr | null }
export interface Category { id: string; name: string; guidance?: string | null; enabled: boolean }
export interface InterestProfile { id: string; interests: string[]; exclusions: string[]; categories: Category[]; updatedAt: string }
export interface Run {
  id: string; status: 'queued' | 'running' | 'completed' | 'partially_completed' | 'failed';
  triggeredBy: 'manual' | 'automations';
  sourcesChecked: number; discoveredCount: number; newCandidateCount: number; keptCount: number; filteredCount: number;
  reportId: string | null; startedAt: string | null; completedAt: string | null; createdAt: string;
  error: ApiErr | null; phase: 'polling' | 'curating' | 'publishing' | null;
  sourceErrors: Array<{ sourceId: string; sourceName: string | null; error: ApiErr }>;
}
export interface Report { id: string; version: number; runId: string; title: string; summary: string; generatedAt: string; keptCount: number; filteredCount: number; sourcesChecked: number }
export interface NewsItem {
  id: string; disposition: 'curated' | 'filtered'; state: 'unread' | 'read' | 'dismissed';
  saved: boolean; categoryId: string | null; title: string; summary: string | null;
  whyItMatters: string | null; skipRationale: string | null; url: string;
  sourceId: string; sourceKind: SourceKind; sourceName: string | null;
  mergedFrom: Array<{ sourceId: string; url: string; sourceName: string | null; sourceKind: SourceKind }>;
  publishedAt: string | null; discoveredAt: string; feedback: ItemFeedback;
}
export interface Mute { id: string; scope: 'source' | 'author' | 'topic' | 'keyword'; sourceId: string | null; value: string | null; reason: string | null }
export interface NewsSummary {
  unreadCount: number; savedCount: number; sourceErrorCount: number;
  lastReportGeneratedAt: string | null; automationLabel: string | null; nextScheduledRunAt: string | null;
}
export interface NewsReportArtifactData {
  version: number; title: string; summary: string; keptCount: number; filteredCount: number; sourcesChecked: number;
  items: Array<{ id: string; title: string; url: string; whyItMatters: string | null }>;
}

export function parseNewsReportArtifact(content?: string): NewsReportArtifactData | undefined {
  if (!content) return undefined;
  try {
    const p = JSON.parse(content) as NewsReportArtifactData;
    return p && typeof p === 'object' && typeof p.title === 'string' && Array.isArray(p.items) ? p : undefined;
  } catch {
    return undefined;
  }
}

export const getNewsSummary = () => api.get<NewsSummary>('/summary');
export const listNewsSources = (limit = 100) => api.get<Page<Source>>('/sources', { limit });
export const createNewsSource = (body: { kind: SourceKind; name: string; config: Record<string, unknown> }) => api.post<Source>('/sources', body);
export const updateNewsSource = (id: string, body: { name?: string; config?: Record<string, unknown> }) => api.patch<Source>(`/sources/${enc(id)}`, body);
export const deleteNewsSource = (id: string) => api.del(`/sources/${enc(id)}`);
export const pauseNewsSource = (id: string) => api.post<Source>(`/sources/${enc(id)}/pause`);
export const resumeNewsSource = (id: string) => api.post<Source>(`/sources/${enc(id)}/resume`);
export const testNewsSourceDraft = (kind: SourceKind, config: Record<string, unknown>) => api.post<SourceTestResult>('/sources/test', { kind, config });
export const pollNewsSource = (id: string) => api.post<SourcePollResult>(`/sources/${enc(id)}/poll`);
export const getInterestProfile = () => api.get<InterestProfile>('/interest-profile');
export const replaceInterestProfile = (body: Pick<InterestProfile, 'interests' | 'exclusions' | 'categories'>) => api.put<InterestProfile>('/interest-profile', body);
export const startNewsRun = (body: { forceAllSources?: boolean } = { forceAllSources: true }) => api.post<Run>('/runs', body);
export const listNewsRuns = (limit = 25) => api.get<Page<Run>>('/runs', { limit });
export const getNewsRun = (id: string) => api.get<Run>(`/runs/${enc(id)}`);
export const listNewsReports = (limit = 25) => api.get<Page<Report>>('/reports', { limit });
export const listNewsItems = (params: { reportId?: string; limit?: number } = {}) => api.get<Page<NewsItem>>('/items', { limit: params.limit ?? 100, reportId: params.reportId });
export const listFilteredNewsItems = (reportId?: string) => api.get<Page<NewsItem>>('/filtered-items', { limit: 100, reportId });
export const updateNewsItem = (id: string, body: { state?: NewsItem['state']; saved?: boolean; feedback?: ItemFeedback }) => api.patch<NewsItem>(`/items/${enc(id)}`, body);
export const batchUpdateNewsItems = (body: { itemIds: string[]; state?: NewsItem['state'] }) => api.post<{ updated: NewsItem[] }>('/items/batch-update', body);
export const restoreNewsItem = (id: string) => api.post<NewsItem>(`/items/${enc(id)}/restore`);
export const listNewsMutes = () => api.get<Page<Mute>>('/mutes', { limit: 100 });
export const createNewsMute = (body: { scope: Mute['scope']; sourceId?: string | null; value?: string | null; reason?: string | null }) => api.post<Mute>('/mutes', body);
export const deleteNewsMute = (id: string) => api.del(`/mutes/${enc(id)}`);
