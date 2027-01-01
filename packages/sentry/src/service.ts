import { HttpError, isPlainObject, submitToSession } from '@quack/sdk';
import { resolveProjectRepo, type SentryClient } from './client.ts';
import type {
  ListIssuesOptions,
  SentryIssue,
  SentryIssueDetail,
  SentryIssueStatus,
  SentryOverview,
  SentryProject,
  SentryStackFrame,
  SentryTriageResult,
} from './types.ts';

export const UNCONFIGURED_MESSAGE = 'Set SENTRY_URL, SENTRY_ORG, and SENTRY_API_TOKEN (or configure Sentry in Settings -> Extensions -> Sentry) to connect GlitchTip or Sentry.';
const OVERVIEW_COUNT_LIMIT = 100;
const OVERVIEW_ISSUES_LIMIT = 50;

export type SentryService = {
  readonly configured: boolean;
  readonly org: string;
  readonly projectRepos: Readonly<Record<string, string>>;
  getOverview: () => Promise<SentryOverview>;
  listProjects: () => Promise<SentryProject[]>;
  listIssues: (opts?: ListIssuesOptions) => Promise<SentryIssue[]>;
  getIssueDetail: (issueId: string) => Promise<SentryIssueDetail>;
  updateIssue: (issueId: string, status: SentryIssueStatus) => Promise<SentryIssue>;
  triageIssue: (issueId: string) => Promise<SentryTriageResult>;
};

export type SentryServiceDeps = {
  client?: SentryClient;
  org?: string;
  projectRepos?: Record<string, string>;
  distributorUrl?: string;
  distributorFetch?: typeof fetch;
  now?: () => number;
};

function isValidHttpUrl(raw: string): boolean {
  if (!/^https?:\/\//.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function checkOptionalUrl(raw: Record<string, unknown>, key: string, problems: string[]): void {
  const val = raw[key];
  if (val === undefined || val === '') return;
  if (typeof val !== 'string' || !isValidHttpUrl(val.trim())) {
    problems.push(`sentry.${key} must be an http(s) URL`);
  }
}

/** Validates optional `extensions.sentry.settings` (`url`, `org`, `publicUrl`, `projectRepos`). */
export function sentrySettingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isPlainObject(raw)) return ['sentry settings must be an object'];
  const problems: string[] = [];
  checkOptionalUrl(raw, 'url', problems);
  checkOptionalUrl(raw, 'publicUrl', problems);
  if (raw.org !== undefined && raw.org !== '' && (typeof raw.org !== 'string' || !raw.org.trim())) {
    problems.push('sentry.org must be a non-empty string');
  }
  if (raw.projectRepos !== undefined && typeof raw.projectRepos !== 'string') {
    problems.push('sentry.projectRepos must be a string');
  }
  return problems;
}

/** Formats normalized stack frames into a concise, readable stacktrace block. */
export function formatStacktrace(frames: readonly SentryStackFrame[], maxFrames = 15): string {
  if (!frames.length) return '';
  const selected = frames.length > maxFrames ? frames.slice(-maxFrames) : frames;
  return selected
    .map((f) => {
      const loc = f.lineNo !== undefined ? `${f.filename}:${f.lineNo}${f.colNo !== undefined ? `:${f.colNo}` : ''}` : f.filename;
      const appTag = f.inApp ? ' [in-app]' : '';
      const line = `  at ${f.function} (${loc})${appTag}`;
      return f.contextLine ? `${line}\n    > ${f.contextLine.trim()}` : line;
    })
    .join('\n');
}

function sanitizeKeySegment(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'issue';
}

/** Builds the canonical Quack session key `sentry:<projectSlug>#<issueId>` for an issue. */
export function sentrySessionKey(projectSlug: string, issueId: string): string {
  return `sentry:${sanitizeKeySegment(projectSlug)}#${issueId.trim()}`;
}

/** Builds a structured investigation prompt for Quack to triage a Sentry/GlitchTip issue. */
export function buildTriagePrompt(detail: SentryIssueDetail): string {
  const { issue, latestEvent, repo } = detail;
  const lines: string[] = [
    `Triage Sentry issue ${issue.shortId}: ${issue.title}`,
    '',
    `- Issue ID: ${issue.id} (${issue.shortId})`,
    `- Project: ${issue.project.name} (${issue.project.slug})`,
    `- Level: ${issue.level} | Status: ${issue.status} | Events: ${issue.count}`,
  ];
  if (repo) lines.push(`- Repository: ${repo}`);
  if (issue.culprit) lines.push(`- Culprit: ${issue.culprit}`);
  if (latestEvent?.environment) lines.push(`- Environment: ${latestEvent.environment}`);
  if (latestEvent?.release) lines.push(`- Release: ${latestEvent.release}`);
  if (latestEvent?.url) lines.push(`- Request URL: ${latestEvent.url}`);
  if (issue.permalink) lines.push(`- Link: ${issue.permalink}`);
  if (latestEvent?.exceptionType || latestEvent?.exceptionValue) {
    lines.push('', `Exception: ${[latestEvent.exceptionType, latestEvent.exceptionValue].filter(Boolean).join(': ')}`);
  }
  const trace = latestEvent ? formatStacktrace(latestEvent.frames) : '';
  if (trace) {
    lines.push('', 'Stack trace (most recent call last):', '```', trace, '```');
  }
  lines.push(
    '',
    repo
      ? `Investigate the root cause in \`${repo}\`, explain what is failing and why, and propose or prepare a fix.`
      : 'Investigate the root cause of this error, explain what is failing and why, and recommend concrete next steps.',
  );
  return lines.join('\n');
}

/** Shared domain operations backing `/apps/sentry/*` and Sentry MCP tools. */
export function createSentryService(deps: SentryServiceDeps): SentryService {
  const org = deps.org?.trim() ?? '';
  const projectRepos = deps.projectRepos ?? {};
  const now = deps.now ?? Date.now;
  const configured = Boolean(deps.client && org);

  const requireClient = (): SentryClient => {
    if (!deps.client || !org) throw new HttpError(503, UNCONFIGURED_MESSAGE, { code: 'sentry_unconfigured' });
    return deps.client;
  };

  const attachIssueRepo = (issue: SentryIssue): SentryIssue => {
    const repo = resolveProjectRepo(projectRepos, issue.project.slug, issue.project.name);
    return repo ? { ...issue, repo } : issue;
  };

  const attachProjectRepo = (project: SentryProject): SentryProject => {
    const repo = resolveProjectRepo(projectRepos, project.slug, project.name);
    return repo ? { ...project, repo } : project;
  };

  async function listProjects(): Promise<SentryProject[]> {
    const projects = await requireClient().listProjects(org);
    return projects.map(attachProjectRepo);
  }

  async function listIssues(opts: ListIssuesOptions = {}): Promise<SentryIssue[]> {
    const issues = await requireClient().listIssues(org, opts);
    return issues.map(attachIssueRepo);
  }

  async function getOverview(): Promise<SentryOverview> {
    if (!configured || !deps.client) {
      return { configured: false, message: UNCONFIGURED_MESSAGE };
    }
    const [rawProjects, rawIssues] = await Promise.all([
      deps.client.listProjects(org),
      deps.client.listIssues(org, { status: 'unresolved', limit: OVERVIEW_COUNT_LIMIT }),
    ]);
    const projects = rawProjects.map(attachProjectRepo);
    const issues = rawIssues.slice(0, OVERVIEW_ISSUES_LIMIT).map(attachIssueRepo);
    return {
      configured: true,
      org,
      publicUrl: deps.client.publicUrl,
      projects,
      counts: {
        unresolved: rawIssues.length,
        unresolvedHasMore: rawIssues.length >= OVERVIEW_COUNT_LIMIT,
        projects: projects.length,
      },
      projectRepos: { ...projectRepos },
      issues,
    };
  }

  async function getIssueDetail(issueId: string): Promise<SentryIssueDetail> {
    const client = requireClient();
    const [rawIssue, latestEvent] = await Promise.all([
      client.getIssue(issueId),
      client.getLatestEvent(issueId).catch(() => undefined),
    ]);
    const issue = attachIssueRepo(rawIssue);
    return {
      issue,
      ...(latestEvent && { latestEvent }),
      ...(issue.repo && { repo: issue.repo }),
    };
  }

  async function updateIssue(issueId: string, status: SentryIssueStatus): Promise<SentryIssue> {
    const updated = await requireClient().updateIssue(issueId, { status });
    return attachIssueRepo(updated);
  }

  async function triageIssue(issueId: string): Promise<SentryTriageResult> {
    const detail = await getIssueDetail(issueId);
    const sessionKey = sentrySessionKey(detail.issue.project.slug, detail.issue.id);
    if (!deps.distributorUrl || !deps.distributorFetch) {
      throw new HttpError(503, 'Distributor session bridge is unavailable for Sentry triage.', { code: 'sentry_triage_unavailable' });
    }
    const existingRes = await deps.distributorFetch(`${deps.distributorUrl}/sessions/${encodeURIComponent(sessionKey)}`).catch(() => null);
    if (existingRes?.ok) {
      const existing = (await existingRes.json().catch(() => null)) as { state?: string } | null;
      if (existing && existing.state !== 'archived') {
        return { sessionKey, created: false };
      }
    }
    const title = `${detail.issue.shortId}: ${detail.issue.title}`.slice(0, 120);
    const submitRes = await submitToSession(
      deps.distributorUrl,
      {
        key: sessionKey,
        agent: 'quack',
        trust: 'private',
        title,
        input: buildTriagePrompt(detail),
        requestId: `sentry-triage:${detail.issue.id}:${now()}`,
      },
      deps.distributorFetch,
    );
    if (!submitRes.ok) {
      const bodyText = await submitRes.text().catch(() => '');
      throw new HttpError(502, `Failed to start triage session (HTTP ${submitRes.status})${bodyText ? `: ${bodyText}` : ''}`, {
        code: 'sentry_triage_failed',
      });
    }
    return { sessionKey, created: true };
  }

  return {
    configured,
    org,
    projectRepos,
    getOverview,
    listProjects,
    listIssues,
    getIssueDetail,
    updateIssue,
    triageIssue,
  };
}
