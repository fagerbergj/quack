import type { Extension } from '@earendil-works/pi-durable';
import { int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appMcpExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';
import type { SentryService } from './service.ts';
import type { SentryIssueStatus, SentryIssueStatusFilter } from './types.ts';

const READ_ONLY = { readOnlyHint: true } as const;
const ISSUE_STATUSES = ['unresolved', 'resolved', 'ignored'] as const;
const ISSUE_STATUS_FILTERS = ['unresolved', 'resolved', 'ignored', 'all'] as const;

const EMPTY_SCHEMA = obj({}, { open: true }) as unknown as Record<string, unknown>;
const LIST_ISSUES_SCHEMA = obj({
  project: opt(str({ description: 'Optional Sentry/GlitchTip project slug' })),
  status: opt(oneOf(ISSUE_STATUS_FILTERS)),
  query: opt(str({ description: 'Optional Sentry search query (e.g. level:error or text substring)' })),
  limit: opt(int({ minimum: 1, maximum: 100, description: 'Maximum issues to return (1-100, default 25)' })),
}, { open: true }) as unknown as Record<string, unknown>;
const GET_ISSUE_SCHEMA = obj({
  issue_id: str({ minLength: 1, description: 'Sentry/GlitchTip numeric issue ID' }),
}, { open: true }) as unknown as Record<string, unknown>;
const UPDATE_ISSUE_SCHEMA = obj({
  issue_id: str({ minLength: 1, description: 'Sentry/GlitchTip numeric issue ID' }),
  status: oneOf(ISSUE_STATUSES),
}, { open: true }) as unknown as Record<string, unknown>;

/** Pre-declared MCP tool descriptors shared between `/apps/sentry/mcp` and session extensions. */
export const SENTRY_TOOL_INFOS: readonly McpToolInfo[] = [
  {
    name: 'sentry_list_projects',
    description: 'List configured Sentry/GlitchTip projects along with any mapped GitHub repositories.',
    inputSchema: EMPTY_SCHEMA,
    annotations: READ_ONLY,
  },
  {
    name: 'sentry_list_issues',
    description: 'List Sentry/GlitchTip error issues with optional project, status (unresolved/resolved/ignored/all), query, and limit filters.',
    inputSchema: LIST_ISSUES_SCHEMA,
    annotations: READ_ONLY,
  },
  {
    name: 'sentry_get_issue',
    description: 'Fetch full details for one Sentry/GlitchTip issue including its latest event stack trace, tags, breadcrumbs, and repository mapping.',
    inputSchema: GET_ISSUE_SCHEMA,
    annotations: READ_ONLY,
  },
  {
    name: 'sentry_update_issue',
    description: 'Resolve, ignore, or reopen (unresolved) a Sentry/GlitchTip issue.',
    inputSchema: UPDATE_ISSUE_SCHEMA,
  },
];

/** Builds executable MCP tool definitions for `/apps/sentry/mcp`. */
export function sentryMcpTools(service: SentryService): McpToolDef[] {
  const byName = new Map(SENTRY_TOOL_INFOS.map((t) => [t.name, t]));
  const meta = (name: string) => byName.get(name)!;
  const strArg = (args: Record<string, unknown>, key: string) => {
    const raw = args[key];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  };
  const ok = (payload: unknown) => ({ text: JSON.stringify(payload, null, 2) });
  const fail = (detail: string) => ({ text: detail, isError: true });

  return [
    {
      ...meta('sentry_list_projects'),
      execute: async () => ok({ projects: await service.listProjects() }),
    },
    {
      ...meta('sentry_list_issues'),
      execute: async (args) => {
        const statusRaw = strArg(args, 'status');
        if (statusRaw && !ISSUE_STATUS_FILTERS.includes(statusRaw as SentryIssueStatusFilter)) {
          return fail('status must be unresolved, resolved, ignored, or all');
        }
        const rawLimit = args.limit;
        if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100)) {
          return fail('limit must be an integer between 1 and 100');
        }
        const issues = await service.listIssues({
          project: strArg(args, 'project'),
          status: statusRaw as SentryIssueStatusFilter | undefined,
          query: strArg(args, 'query'),
          limit: rawLimit,
        });
        return ok({ issues });
      },
    },
    {
      ...meta('sentry_get_issue'),
      execute: async (args) => {
        const issueId = strArg(args, 'issue_id');
        if (!issueId) return fail('issue_id is required');
        return ok(await service.getIssueDetail(issueId));
      },
    },
    {
      ...meta('sentry_update_issue'),
      execute: async (args) => {
        const issueId = strArg(args, 'issue_id');
        if (!issueId) return fail('issue_id is required');
        const status = strArg(args, 'status');
        if (!status || !ISSUE_STATUSES.includes(status as SentryIssueStatus)) {
          return fail('status must be resolved, ignored, or unresolved');
        }
        return ok(await service.updateIssue(issueId, status as SentryIssueStatus));
      },
    },
  ];
}

/** Session extension exposing deferred Sentry/GlitchTip MCP tools. */
export function sentrySessionExtensions(
  opts: { deferred?: boolean; endpoint?: { url: string; token: string }; fetch?: typeof fetch } = {},
): Extension[] {
  return appMcpExtension('sentry', SENTRY_TOOL_INFOS, {
    deferred: opts.deferred ?? true,
    endpoint: opts.endpoint,
    fetch: opts.fetch,
  });
}
