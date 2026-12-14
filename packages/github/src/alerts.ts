import type { IncomingMessage, ServerResponse } from 'node:http';
import { serviceHttp } from '@quack/sdk';
import type { GithubApp } from './app.ts';
import { alertFieldsOf } from './webhook-events.ts';

export const DISMISS_REASONS = ['fix_started', 'inaccurate', 'no_bandwidth', 'not_used', 'tolerable_risk'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];
export const MAX_DISMISS_COMMENT = 280;

const VALID_STATES = new Set(['open', 'dismissed', 'fixed', 'auto_dismissed']);
const VALID_REASONS = new Set<string>(DISMISS_REASONS);
const MAX_PAGES = 5;
const NEXT_LINK_RE = /<([^>]+)>;\s*rel="next"/i;
const { send, problem: sendProblem, json: readJson } = serviceHttp({ maxBody: 64 * 1024 });

export type DependabotAlertSummary = NonNullable<ReturnType<typeof alertFieldsOf>>;
export type DependabotPullSummary = { number: number; title: string; headRef: string; url: string };

type RawPull = { number?: number; title?: string; user?: { login?: string } | null; head?: { ref?: string }; html_url?: string };

function nextPath(link: string | undefined): string | undefined {
  const href = link ? NEXT_LINK_RE.exec(link)?.[1] : undefined;
  if (!href) return undefined;
  const u = new URL(href, 'https://api.github.com');
  return `${u.pathname}${u.search}`;
}

async function pagedGet<T>(app: GithubApp, owner: string, repo: string, initialPath: string): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let next: string | undefined = initialPath;
  for (let page = 0; page < MAX_PAGES && next; page++) {
    const res = await app.asInstallation(owner, repo, 'GET', next);
    if (Array.isArray(res.json)) items.push(...(res.json as T[]));
    next = nextPath(res.link);
  }
  return { items, truncated: Boolean(next) };
}

async function openDependabotPulls(app: GithubApp, owner: string, repo: string): Promise<{ pulls: DependabotPullSummary[]; truncated: boolean }> {
  const { items, truncated } = await pagedGet<RawPull>(app, owner, repo, `/repos/${owner}/${repo}/pulls?state=open&per_page=100`);
  const pulls = items
    .filter((p) => p.user?.login === 'dependabot[bot]' && typeof p.number === 'number')
    .map((p) => ({ number: p.number!, title: p.title ?? '', headRef: p.head?.ref ?? '', url: p.html_url ?? '' }));
  return { pulls, truncated };
}

function parseDismissBody(raw: unknown): { state: 'dismissed'; dismissed_reason: DismissReason; dismissed_comment: string } | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'body must be a JSON object';
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['state', 'dismissed_reason', 'dismissed_comment']);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return 'unexpected fields; only state, dismissed_reason, and dismissed_comment are allowed';
  if (obj.state !== 'dismissed') return 'state must be "dismissed"';
  if (typeof obj.dismissed_reason !== 'string' || !VALID_REASONS.has(obj.dismissed_reason)) {
    return `dismissed_reason must be one of: ${DISMISS_REASONS.join(', ')}`;
  }
  const comment = typeof obj.dismissed_comment === 'string' ? obj.dismissed_comment.trim() : '';
  if (!comment) return 'dismissed_comment must be a non-empty string';
  if (comment.length > MAX_DISMISS_COMMENT) return `dismissed_comment exceeds GitHub's ${MAX_DISMISS_COMMENT}-character limit (${comment.length} supplied)`;
  return { state: 'dismissed', dismissed_reason: obj.dismissed_reason as DismissReason, dismissed_comment: comment };
}

async function listAlerts(req: IncomingMessage, res: ServerResponse, app: GithubApp, owner: string, repo: string) {
  const state = new URL(req.url ?? '', 'http://x').searchParams.get('state') ?? 'open';
  if (!VALID_STATES.has(state)) return sendProblem(res, 400, `state must be one of: ${[...VALID_STATES].join(', ')}`);
  const [alertsPage, pullsPage] = await Promise.all([
    pagedGet<unknown>(app, owner, repo, `/repos/${owner}/${repo}/dependabot/alerts?state=${encodeURIComponent(state)}&per_page=100`),
    openDependabotPulls(app, owner, repo),
  ]);
  const alerts = alertsPage.items.map(alertFieldsOf).filter((a): a is DependabotAlertSummary => Boolean(a));
  send(res, 200, { alerts, dependabotPulls: pullsPage.pulls, ...(alertsPage.truncated && { alertsTruncated: true }), ...(pullsPage.truncated && { pullsTruncated: true }) });
}

async function getAlert(res: ServerResponse, app: GithubApp, baseRefOverride: string | undefined, owner: string, repo: string, num: string) {
  const [alertRes, pullsPage, repoRes] = await Promise.all([
    app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/dependabot/alerts/${num}`),
    openDependabotPulls(app, owner, repo),
    baseRefOverride ? undefined : app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}`),
  ]);
  const alert = alertFieldsOf(alertRes.json);
  if (!alert) return sendProblem(res, 404, 'no such dependabot alert');
  const baseRef = baseRefOverride ?? ((repoRes?.json as { default_branch?: string } | undefined)?.default_branch || 'main');
  send(res, 200, { alert, baseRef, dependabotPulls: pullsPage.pulls, ...(pullsPage.truncated && { pullsTruncated: true }) });
}

async function dismissAlert(req: IncomingMessage, res: ServerResponse, app: GithubApp, owner: string, repo: string, num: string) {
  const parsed = parseDismissBody(await readJson(req));
  if (typeof parsed === 'string') return sendProblem(res, 400, parsed);
  const updated = await app.asInstallation(owner, repo, 'PATCH', `/repos/${owner}/${repo}/dependabot/alerts/${num}`, parsed);
  const alert = alertFieldsOf(updated.json);
  send(res, 200, { ...(alert ?? { number: Number(num), state: 'dismissed', url: '' }), dismissed_reason: parsed.dismissed_reason, dismissed_comment: parsed.dismissed_comment });
}

/** Handles GET/PATCH `/dependabot-alerts/{owner}/{repo}[/{number}]` proxied through the GitHub App installation. */
export async function alertRoute(
  req: IncomingMessage,
  res: ServerResponse,
  app: GithubApp,
  baseFor: (owner: string, repo: string) => string | undefined,
  path: string,
): Promise<boolean> {
  const m = /^\/dependabot-alerts\/([\w.-]+)\/([\w.-]+)(?:\/([1-9]\d*))?$/.exec(path);
  if (!m) return false;
  const [, owner, repo, num] = m;
  if (req.method === 'GET' && !num) return (await listAlerts(req, res, app, owner, repo), true);
  if (req.method === 'GET' && num) return (await getAlert(res, app, baseFor(owner, repo), owner, repo, num), true);
  if (req.method === 'PATCH' && num) return (await dismissAlert(req, res, app, owner, repo, num), true);
  return false;
}
