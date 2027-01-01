import { createClient } from '../../api.ts';

const api = createClient('apps/sentry');

export type SentryIssueStatus = 'unresolved' | 'resolved' | 'ignored';
export type SentryIssueStatusFilter = SentryIssueStatus | 'all';

export type SentryProject = { id: string; slug: string; name: string; platform?: string; repo?: string };

export type SentryIssue = {
  id: string;
  shortId: string;
  title: string;
  culprit: string;
  level: string;
  status: string;
  count: number;
  userCount: number;
  firstSeen: string;
  lastSeen: string;
  permalink: string;
  project: { id: string; slug: string; name: string };
  repo?: string;
};

export type SentryStackFrame = {
  filename: string;
  function: string;
  lineNo?: number;
  colNo?: number;
  inApp: boolean;
  contextLine?: string;
};

export type SentryBreadcrumb = Partial<Record<'timestamp' | 'type' | 'category' | 'level' | 'message', string>>;

export type SentryEventDetail = {
  eventId: string;
  frames: SentryStackFrame[];
  tags: Array<{ key: string; value: string }>;
  breadcrumbs: SentryBreadcrumb[];
} & Partial<Record<'dateCreated' | 'message' | 'exceptionType' | 'exceptionValue' | 'release' | 'environment' | 'url', string>>;

export type SentryOverview =
  | { configured: false; message: string }
  | {
      configured: true;
      org: string;
      publicUrl: string;
      projects: SentryProject[];
      counts: { unresolved: number; unresolvedHasMore?: boolean; projects: number };
      projectRepos: Record<string, string>;
      issues: SentryIssue[];
    };

export type SentryIssueDetail = { issue: SentryIssue; latestEvent?: SentryEventDetail; repo?: string };

export const getSentryOverview = () => api.get<SentryOverview>('/overview');

export const listSentryIssues = (opts?: { project?: string; status?: SentryIssueStatusFilter; q?: string; limit?: number }) =>
  api.get<{ issues: SentryIssue[] }>('/issues', opts);

export const getSentryIssue = (id: string) =>
  api.get<SentryIssueDetail>(`/issues/${encodeURIComponent(id)}`);

export const updateSentryIssue = (id: string, status: SentryIssueStatus) =>
  api.patch<SentryIssue>(`/issues/${encodeURIComponent(id)}`, { status });

export const triageSentryIssue = (id: string) =>
  api.post<{ sessionKey: string; created: boolean }>(`/issues/${encodeURIComponent(id)}/triage`, {});
