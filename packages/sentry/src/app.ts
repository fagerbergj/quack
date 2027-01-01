import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest,
  checkedSettings,
  createMcpHandler,
  methodNotAllowed,
  notFound,
  safeDecode,
  sendError,
  serviceHttp,
  unprocessable,
  type App,
  type AppContext,
} from '@quack/sdk';
import { createSentryClient, parseProjectRepos, type SentryClient } from './client.ts';
import { createSentryService, sentrySettingsProblems, type SentryService } from './service.ts';
import { sentryMcpTools } from './tools.ts';
import type { SentryIssueStatus, SentryIssueStatusFilter, SentrySettings } from './types.ts';
import { createSentryWebhook } from './webhook.ts';

export type SentryAppDeps = {
  fetch?: typeof fetch;
  client?: SentryClient;
  now?: () => number;
  webhookCooldownMs?: number;
  webhookMaxSeen?: number;
};

const http = serviceHttp();
const PATCH_ISSUE_KEYS = new Set(['status']);
const ISSUE_STATUSES = new Set<SentryIssueStatus>(['unresolved', 'resolved', 'ignored']);
const ISSUE_STATUS_FILTERS = new Set<SentryIssueStatusFilter>(['unresolved', 'resolved', 'ignored', 'all']);

function decodeSegment(raw: string, label: string): string {
  const decoded = safeDecode(raw);
  if (!decoded || !decoded.trim()) throw badRequest(`invalid ${label}`);
  return decoded.trim();
}

function parseLimitParam(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) throw badRequest('limit must be an integer');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw badRequest('limit must be an integer between 1 and 100');
  }
  return value;
}

function parseStatusFilter(raw: string | null): SentryIssueStatusFilter | undefined {
  if (raw === null || raw === '') return undefined;
  const normalized = raw.trim().toLowerCase() as SentryIssueStatusFilter;
  if (!ISSUE_STATUS_FILTERS.has(normalized)) {
    throw badRequest('status must be unresolved, resolved, ignored, or all');
  }
  return normalized;
}

async function parsePatchIssueBody(req: IncomingMessage): Promise<SentryIssueStatus> {
  const body = await http.jsonObject(req, { allowedKeys: PATCH_ISSUE_KEYS });
  const status = typeof body.status === 'string' ? body.status.trim().toLowerCase() : '';
  if (!ISSUE_STATUSES.has(status as SentryIssueStatus)) {
    throw unprocessable('status must be resolved, ignored, or unresolved', 'invalid_field');
  }
  return status as SentryIssueStatus;
}

function resolveSentryConfig(settings: SentrySettings, env: NodeJS.ProcessEnv, deps: SentryAppDeps): {
  client?: SentryClient;
  org: string;
  publicUrl?: string;
  projectRepos: Record<string, string>;
} {
  const org = settings.org?.trim() || env.SENTRY_ORG?.trim() || '';
  const publicUrl = settings.publicUrl?.trim() || env.SENTRY_PUBLIC_URL?.trim() || undefined;
  const projectRepos = parseProjectRepos(settings.projectRepos);
  if (deps.client) return { client: deps.client, org, publicUrl: publicUrl ?? deps.client.publicUrl, projectRepos };
  const baseUrl = settings.url?.trim() || env.SENTRY_URL?.trim() || '';
  const apiToken = env.SENTRY_API_TOKEN?.trim() || '';
  if (!baseUrl || !apiToken) return { org, publicUrl, projectRepos };
  const client = createSentryClient({
    baseUrl,
    apiToken,
    publicUrl,
    fetch: deps.fetch,
  });
  return { client, org, publicUrl: client.publicUrl, projectRepos };
}

async function handleIssueRoute(service: SentryService, pathname: string, method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const triageMatch = /^\/issues\/([^/]+)\/triage$/.exec(pathname);
  if (triageMatch) {
    if (method !== 'POST') { methodNotAllowed(res, 'POST'); return true; }
    const id = decodeSegment(triageMatch[1]!, 'issue id');
    http.send(res, 200, await service.triageIssue(id));
    return true;
  }
  const detailMatch = /^\/issues\/([^/]+)$/.exec(pathname);
  if (detailMatch) {
    const id = decodeSegment(detailMatch[1]!, 'issue id');
    if (method === 'GET') { http.send(res, 200, await service.getIssueDetail(id)); return true; }
    if (method === 'PATCH') { http.send(res, 200, await service.updateIssue(id, await parsePatchIssueBody(req))); return true; }
    methodNotAllowed(res, 'GET, PATCH');
    return true;
  }
  return false;
}

/** Creates the in-process `/apps/sentry/*` app backed by GlitchTip or upstream Sentry. */
export function createSentryApp(
  ctx: Pick<AppContext, 'settings' | 'env' | 'emit' | 'distributorUrl' | 'fetch'>,
  deps: SentryAppDeps = {},
): App {
  const settings = checkedSettings<SentrySettings | undefined>('sentry', ctx.settings, sentrySettingsProblems) ?? {};
  const { client, org, publicUrl, projectRepos } = resolveSentryConfig(settings, ctx.env, deps);
  const service = createSentryService({
    client,
    org,
    projectRepos,
    distributorUrl: ctx.distributorUrl,
    distributorFetch: ctx.fetch,
    now: deps.now,
  });
  const webhook = createSentryWebhook({
    secret: ctx.env.SENTRY_WEBHOOK_SECRET,
    client,
    publicUrl,
    projectRepos,
    emit: ctx.emit,
    now: deps.now,
    cooldownMs: deps.webhookCooldownMs,
    maxSeen: deps.webhookMaxSeen,
  });
  const mcp = createMcpHandler({
    name: 'quack-sentry',
    version: '1.0.0',
    tools: sentryMcpTools(service),
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://sentry');
    if (url.pathname === '/mcp') return mcp(req, res);
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      if (url.pathname === '/webhook') {
        if (method !== 'POST') { methodNotAllowed(res, 'POST'); return; }
        await webhook.handle(req, url, res);
        return;
      }
      if (url.pathname === '/overview') {
        if (method !== 'GET') { methodNotAllowed(res, 'GET'); return; }
        http.send(res, 200, await service.getOverview());
        return;
      }
      if (url.pathname === '/issues') {
        if (method !== 'GET') { methodNotAllowed(res, 'GET'); return; }
        const issues = await service.listIssues({
          project: url.searchParams.get('project')?.trim() || undefined,
          status: parseStatusFilter(url.searchParams.get('status')),
          query: url.searchParams.get('q')?.trim() || undefined,
          limit: parseLimitParam(url.searchParams.get('limit')),
        });
        http.send(res, 200, { issues });
        return;
      }
      if (await handleIssueRoute(service, url.pathname, method, req, res)) return;
      throw notFound('not found');
    } catch (err) {
      sendError(res, err);
    }
  }

  return { handle, stop: () => webhook.clear() };
}
