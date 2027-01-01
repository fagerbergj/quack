export type SentrySettings = {
  url?: string;
  org?: string;
  publicUrl?: string;
  projectRepos?: string;
};

export type SentryIssueStatus = 'unresolved' | 'resolved' | 'ignored';
export type SentryIssueStatusFilter = SentryIssueStatus | 'all';

export type SentryProject = {
  id: string;
  slug: string;
  name: string;
  platform?: string;
  repo?: string;
};

export type SentryIssueProject = {
  id: string;
  slug: string;
  name: string;
};

export type SentryIssueMetadata = {
  type?: string;
  value?: string;
  filename?: string;
  function?: string;
};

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
  project: SentryIssueProject;
  repo?: string;
  type?: string;
  metadata?: SentryIssueMetadata;
};

export type SentryStackFrame = {
  filename: string;
  function: string;
  lineNo?: number;
  colNo?: number;
  inApp: boolean;
  contextLine?: string;
};

export type SentryTag = {
  key: string;
  value: string;
};

export type SentryBreadcrumb = {
  timestamp?: string;
  type?: string;
  category?: string;
  level?: string;
  message?: string;
};

export type SentryEventDetail = {
  eventId: string;
  dateCreated?: string;
  message?: string;
  exceptionType?: string;
  exceptionValue?: string;
  frames: SentryStackFrame[];
  tags: SentryTag[];
  breadcrumbs: SentryBreadcrumb[];
  release?: string;
  environment?: string;
  url?: string;
};

export type SentryOverviewCounts = {
  unresolved: number;
  unresolvedHasMore: boolean;
  projects: number;
};

export type SentryOverview =
  | {
      configured: false;
      message: string;
    }
  | {
      configured: true;
      org: string;
      publicUrl: string;
      projects: SentryProject[];
      counts: SentryOverviewCounts;
      projectRepos: Record<string, string>;
      issues: SentryIssue[];
    };

export type SentryIssueDetail = {
  issue: SentryIssue;
  latestEvent?: SentryEventDetail;
  repo?: string;
};

export type SentryTriageResult = {
  sessionKey: string;
  created: boolean;
};

export type ListIssuesOptions = {
  project?: string;
  query?: string;
  status?: SentryIssueStatusFilter;
  limit?: number;
};
