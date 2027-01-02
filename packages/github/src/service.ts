import type { IncomingMessage, ServerResponse } from 'node:http';
import { isPlainObject, sendProblem, serviceHttp, tooLarge, type App, type AppContext, type DomainEvent } from '@quack/sdk';
import { alertRoute } from './alerts.ts';
import { GithubError, listOpenPulls, NoInstallation, RateLimited, type GithubApp } from './app.ts';
import { mergePullRequest } from './automerge.ts';
import { checkPrMergeability } from './conflicts.ts';
import { fanoutRepos } from './fanout.ts';
import { allCheckRuns, allReviews, reviewFeedback, type GithubReview } from './feedback.ts';
import { pullEventStream } from './events.ts';
import {
  aggregateCheckRuns,
  emitMergeabilityIfChanged,
  FAILURE_CONCLUSIONS,
  PASSING_CONCLUSIONS,
  type MergeabilityPrPayload,
} from './mergeability.ts';
import { MIRROR_PATH, pullOf, pullStates } from './pulls.ts';
import type { AutoMergeSettings } from './settings.ts';
import { closedIssues, stripMentions, verifySignature } from './webhook.ts';
import { webhookEventFor } from './webhook-events.ts';
import { minimizeNodes, postIssueComment, resolvePendingPlanFromWebhook } from './plan-github.ts';

export type ServiceConfig = {
  webhookSecret: string; distributorUrl: string; fetch?: typeof fetch; issueBase?: Record<string, string>;
  statesFile?: string; emit?: AppContext['emit']; publicBaseUrl?: string; autoMerge?: AutoMergeSettings;
  now?: () => number; sleep?: (ms: number) => Promise<void>;
};

const BACKOFF_CAP_MS = 30_000;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const { send, readBody: raw } = serviceHttp({ maxBody: 5 << 20 });
const EVENTS = new Set(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']);
const NAME = /^[\w.-]+$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

async function fetchAgentStatus(distributorUrl: string, agent: string, doFetch: typeof fetch): Promise<string | undefined> {
  const res = await doFetch(`${distributorUrl}/agents`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const listed = ((await res.json()) as { agents: Array<{ name: string; status: string }> }).agents.find((a) => a.name === agent);
  if (listed) return listed.status;
  const detail = await doFetch(`${distributorUrl}/agents/${encodeURIComponent(agent)}`);
  if (detail.status === 404) return undefined;
  if (!detail.ok) throw new Error(`HTTP ${detail.status}`);
  const body = (await detail.json()) as { status?: unknown };
  return typeof body?.status === 'string' ? body.status : undefined;
}

export async function assertPromoted(distributorUrl: string, agent: string, sleep: (ms: number) => Promise<void> = pause, doFetch: typeof fetch = fetch): Promise<void> {
  let status: string | undefined;
  for (let delay = 1_000, done = false; !done; delay = Math.min(delay * 2, BACKOFF_CAP_MS)) {
    try { status = await fetchAgentStatus(distributorUrl, agent, doFetch); done = true; } catch { await sleep(delay); }
  }
  if (!status) throw new Error(`agent ${agent} is not registered with the distributor`);
  if (status !== 'promoted') throw new Error(`agent ${agent} is ${status}; only a promoted agent can back the unattended GitHub trigger`);
}

/** owner/repo from a github.com URL such as https://github.com/acme/widgets(.git); undefined otherwise. */
export function ownerRepo(rawUrl: string): { owner: string; repo: string } | undefined {
  try {
    const u = new URL(rawUrl);
    const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
    const [owner, name] = parts;
    const repo = name?.replace(/\.git$/, '');
    return u.hostname.toLowerCase() === 'github.com' && parts.length === 2 && NAME.test(owner) && repo && NAME.test(repo) ? { owner, repo } : undefined;
  } catch { return undefined; }
}

const closed = (r: unknown, keys: string[]): r is Record<string, unknown> => isPlainObject(r) && Object.keys(r).every((k) => keys.includes(k));
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const readJson = async (req: IncomingMessage) => JSON.parse((await raw(req)).toString('utf8')) as unknown;
const baseFor = (bases: Record<string, string> | undefined, owner: string, repo: string) =>
  Object.entries(bases ?? {}).find(([r]) => r.toLowerCase() === `${owner}/${repo}`.toLowerCase())?.[1];
const isBot = (v: { user?: { login?: string } | null } | null | undefined, slug: string) => String(v?.user?.login).toLowerCase() === `${slug}[bot]`.toLowerCase();
const deliveryMark = (requestId: string) => `\n\n<!-- quack-delivery: ${encodeURIComponent(requestId)} -->`;

type States = ReturnType<typeof pullStates>;
type WebhookPayload = { action?: string; pull_request?: Parameters<typeof pullOf>[0]; repository?: { full_name?: string } };
type Target = { owner: string; repo: string; number: number };
type Comment = { path: string; line: number; body: string };
type LivePrPayload = { title?: string; body?: string | null; state?: string; merged?: boolean; user?: { login?: string } | null; head: { sha: string; ref: string; repo?: { full_name?: string } | null }; base: { ref: string; repo?: { private?: boolean } | null } };
type IssuePayload = { number: number; title?: string; body?: string | null; pull_request?: unknown; user?: { login?: string } | null; state?: string; labels?: Array<string | { name?: string }> };

function recordState(states: States, event: string | undefined, p: WebhookPayload): boolean {
  if (event !== 'pull_request' || !p.pull_request || !p.action || !['closed', 'reopened'].includes(p.action) || !p.repository?.full_name) return false;
  states.write(p.repository.full_name, pullOf(p.pull_request), p.action);
  return true;
}

function prEnrichmentFields(pr: Record<string, unknown>): Record<string, unknown> {
  const author = typeof (pr.user as { login?: unknown } | undefined)?.login === 'string' ? (pr.user as { login: string }).login : '';
  const baseRef = (pr.base as { ref?: unknown } | undefined)?.ref;
  const labels = Array.isArray(pr.labels) ? pr.labels.map((l) => (typeof (l as { name?: unknown })?.name === 'string' ? (l as { name: string }).name : '')).filter(Boolean) : undefined;
  return {
    ...(author && { author }), ...(typeof pr.state === 'string' && { state: pr.state }), ...(typeof pr.draft === 'boolean' && { draft: pr.draft }),
    ...(typeof pr.title === 'string' && { title: pr.title }), ...(typeof baseRef === 'string' && { baseRef }), ...(labels && { labels }),
    ...(typeof pr.html_url === 'string' && pr.html_url && { url: pr.html_url }),
  };
}

async function enrichChecksCompleted(app: GithubApp, event: DomainEvent): Promise<{ event: DomainEvent; pr?: MergeabilityPrPayload }> {
  const { owner, repo, number } = event.data;
  if (!nonEmpty(owner) || !nonEmpty(repo) || typeof number !== 'number') return { event };
  try {
    const pr = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json;
    if (!isPlainObject(pr)) return { event };
    return { event: { ...event, data: { ...event.data, ...prEnrichmentFields(pr) } }, pr: pr as MergeabilityPrPayload };
  } catch (err) {
    console.warn(`github: could not enrich check_suite for ${owner}/${repo}#${number}: ${String(err)}`);
    return { event };
  }
}

async function resolveSuiteChecksConclusion(
  app: GithubApp,
  owner: string,
  repo: string,
  headSha: string,
  suiteConclusion: string,
): Promise<string | undefined> {
  if (FAILURE_CONCLUSIONS.has(suiteConclusion)) return suiteConclusion;
  if (!PASSING_CONCLUSIONS.has(suiteConclusion)) return undefined;
  try {
    return aggregateCheckRuns(await allCheckRuns(app, owner, repo, headSha));
  } catch (err) {
    console.warn(`github: could not aggregate check runs for ${owner}/${repo}@${headSha}: ${String(err)}`);
    return undefined;
  }
}

async function emitSuiteMergeability(
  app: GithubApp,
  config: ServiceConfig,
  states: States,
  event: DomainEvent,
  pr: MergeabilityPrPayload | undefined,
): Promise<void> {
  if (!config.emit || !pr || (pr.state && pr.state !== 'open')) return;
  const { owner, repo, headSha: suiteHeadSha, conclusion: rawConclusion, isPrivate } = event.data;
  const prHeadSha = typeof pr.head?.sha === 'string' ? pr.head.sha : '';
  if (!nonEmpty(owner) || !nonEmpty(repo) || !prHeadSha) return;
  if (nonEmpty(suiteHeadSha) && prHeadSha.toLowerCase() !== suiteHeadSha.toLowerCase()) return;
  const checksConclusion = await resolveSuiteChecksConclusion(app, owner, repo, prHeadSha, typeof rawConclusion === 'string' ? rawConclusion.toLowerCase() : '');
  if (!checksConclusion) return;
  emitMergeabilityIfChanged(states, config.emit, owner, repo, pr, { checksConclusion, isPrivate: Boolean(isPrivate) });
}

async function webhook(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, states: States) {
  const body = await raw(req);
  if (!verifySignature(config.webhookSecret, body, req.headers['x-hub-signature-256'] as string | undefined)) return send(res, 401, { error: 'bad signature' });
  const event = req.headers['x-github-event'] as string | undefined;
  const hook = JSON.parse(body.toString('utf8'));
  const rawEvent = webhookEventFor(event, hook, String(req.headers['x-github-delivery'] ?? ''));
  const enriched = config.emit && rawEvent?.type === 'github.pr.checks_completed' ? await enrichChecksCompleted(app, rawEvent) : { event: rawEvent, pr: undefined };
  const domainEvent = enriched.event;
  const planDecision = await resolvePendingPlanFromWebhook(app, config, domainEvent);
  if (planDecision) return send(res, 202, { session: planDecision.session, planDecision: planDecision.choice });
  if (domainEvent) config.emit?.(domainEvent);
  if (domainEvent?.type === 'github.pr.checks_completed') await emitSuiteMergeability(app, config, states, domainEvent, enriched.pr);
  if (recordState(states, event, hook)) return send(res, 200, { recorded: true });
  send(res, domainEvent ? 202 : 200, domainEvent ? { emitted: domainEvent.type } : { ignored: true });
}

async function gitCredential(req: IncomingMessage, res: ServerResponse, app: GithubApp) {
  const target = ownerRepo(new URL(req.url ?? '', 'http://x').searchParams.get('url') ?? '');
  if (!target) return sendProblem(res, 404, 'not a github.com repository');
  const { token, expiresAt } = await app.credentialFor(target.owner, target.repo);
  res.setHeader('cache-control', 'no-store');
  send(res, 200, { username: 'x-access-token', token, expiresAt });
}

const REVIEW_KEYS = ['event', 'body', 'comments', 'commitId', 'fallbackBody', 'requestId'];
const isComment = (c: unknown): c is Comment => closed(c, ['path', 'line', 'body']) && typeof c.path === 'string' && Number.isInteger(c.line) && typeof c.body === 'string';

function reviewRequest(r: unknown) {
  if (!closed(r, REVIEW_KEYS) || !EVENTS.has(String(r.event)) || !nonEmpty(r.body) || !nonEmpty(r.requestId)) return undefined;
  if (r.comments !== undefined && !(Array.isArray(r.comments) && r.comments.every(isComment))) return undefined;
  if ([r.commitId, r.fallbackBody].some((v) => v !== undefined && typeof v !== 'string')) return undefined;
  return { event: r.event as string, body: r.body, requestId: r.requestId, comments: (r.comments ?? []) as Comment[], commitId: r.commitId as string | undefined, fallbackBody: r.fallbackBody as string | undefined };
}

async function livePull(res: ServerResponse, app: GithubApp, t: Target, slug: string, r: NonNullable<ReturnType<typeof reviewRequest>>): Promise<{ own: boolean } | undefined> {
  if (r.commitId !== undefined && !FULL_SHA.test(r.commitId)) return sendProblem(res, 400, 'commitId must be a full 40-character lowercase sha'), undefined;
  if (r.commitId === undefined && r.event === 'COMMENT') return { own: false };
  const pr = (await app.asInstallation(t.owner, t.repo, 'GET', `/repos/${t.owner}/${t.repo}/pulls/${t.number}`)).json as LivePrPayload | undefined;
  if (r.commitId !== undefined) {
    if (!pr) return sendProblem(res, 404, 'no such pull request'), undefined;
    if (pr.head.sha !== r.commitId) return sendProblem(res, 409, `commitId ${r.commitId} is not the live head of ${t.owner}/${t.repo}#${t.number}; the live head is ${pr.head.sha}`, { liveHead: pr.head.sha }), undefined;
  }
  return { own: r.event !== 'COMMENT' && isBot(pr, slug) };
}

async function postReview(req: IncomingMessage, res: ServerResponse, app: GithubApp, t: Target) {
  const r = reviewRequest(await readJson(req));
  if (!r) return sendProblem(res, 400, 'need event (APPROVE|REQUEST_CHANGES|COMMENT), a non-empty body and requestId, with comments as { path, line, body } and no other fields');
  const slug = await app.slug();
  const mark = deliveryMark(r.requestId);
  const earlier: GithubReview[] = await allReviews(app, t.owner, t.repo, `/repos/${t.owner}/${t.repo}/pulls/${t.number}`, Infinity);
  const repeat = earlier.find((v) => isBot(v, slug) && String(v.body ?? '').includes(mark.trim()));
  if (repeat) return send(res, 200, { id: repeat.id, url: repeat.html_url });
  const live = await livePull(res, app, t, slug, r);
  if (!live) return;
  const { own } = live;
  const lead = own ? `**Verdict: ${r.event === 'APPROVE' ? 'approve' : 'request changes'}.** GitHub does not take this verdict from a pull request's own author, so it is posted as a comment.\n\n` : '';
  const post = (body: string, inline: Comment[]) => app.asInstallation(t.owner, t.repo, 'POST', `/repos/${t.owner}/${t.repo}/pulls/${t.number}/reviews`, {
    event: own ? 'COMMENT' : r.event, body: stripMentions(lead + body, slug) + mark, ...(r.commitId ? { commit_id: r.commitId } : {}),
    ...(inline.length ? { comments: inline.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: stripMentions(c.body, slug) })) } : {}),
  });
  const posted = (await post(r.body, r.comments).catch((err) => {
    if (!r.comments.length || !(err instanceof GithubError) || err.status !== 422) throw err;
    return post(r.fallbackBody ?? r.body, []);
  })).json as { id?: number; html_url?: string } | undefined;
  await minimizeNodes(app, t, earlier.filter((v) => isBot(v, slug) && typeof v.node_id === 'string' && v.node_id && v.id !== posted?.id && String(v.body ?? '').trim()), 'could not minimize review');
  send(res, 201, { id: posted?.id, url: posted?.html_url });
}

const gone = (err: unknown) => { if (err instanceof GithubError && err.status === 410) return undefined; throw err; };

async function prFacts(app: GithubApp, owner: string, repo: string, number: number) {
  const pr = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json as LivePrPayload | undefined;
  if (!pr) return undefined;
  const [checkRuns, issues] = await Promise.all([
    allCheckRuns(app, owner, repo, pr.head.sha),
    Promise.all(closedIssues(pr.body ?? undefined).map((n) => app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/issues/${n}`).then((r) => r.json as IssuePayload | undefined, gone))),
  ]);
  return {
    owner, repo, number, title: pr.title, body: pr.body ?? '', author: pr.user?.login,
    state: pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
    headSha: pr.head.sha, headRef: pr.head.ref, baseRef: pr.base.ref, headRepo: pr.head.repo?.full_name ?? '',
    checks: checkRuns.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion })),
    linkedIssues: issues.filter((i): i is IssuePayload => Boolean(i)).map((i) => ({ number: i.number, title: i.title, body: i.body ?? '' })),
  };
}

async function issueRoute(res: ServerResponse, app: GithubApp, owner: string, repo: string, number: number, base?: string) {
  const issue = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/issues/${number}`)).json as IssuePayload | undefined;
  if (!issue || issue.pull_request) return sendProblem(res, 404, 'no such issue');
  const baseRef = base ?? ((await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}`)).json as { default_branch?: string } | undefined)?.default_branch;
  send(res, 200, { owner, repo, number, title: issue.title, body: issue.body ?? '', author: issue.user?.login ?? null, state: issue.state, labels: (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)), baseRef });
}

type OpenPrBody = { head: string; base: string; title: string; body: string; draft?: boolean; labels?: string[] };

function parseOpenPrBody(r: unknown): OpenPrBody | undefined {
  if (!closed(r, ['head', 'base', 'title', 'body', 'draft', 'labels'])) return undefined;
  if (!nonEmpty(r.head) || !nonEmpty(r.base) || !nonEmpty(r.title) || typeof r.body !== 'string') return undefined;
  if (r.draft !== undefined && typeof r.draft !== 'boolean') return undefined;
  if (r.labels !== undefined && (!Array.isArray(r.labels) || !r.labels.every(nonEmpty))) return undefined;
  return r as OpenPrBody;
}

async function openPullRequest(req: IncomingMessage, res: ServerResponse, app: GithubApp, owner: string, repo: string) {
  const r = parseOpenPrBody(await readJson(req));
  if (!r) return sendProblem(res, 400, 'need head, base, a non-empty title, a body, optional draft boolean and labels array, and no other fields');
  const slug = await app.slug();
  const created = (await app.asInstallation(owner, repo, 'POST', `/repos/${owner}/${repo}/pulls`, {
    head: r.head, base: r.base, title: stripMentions(r.title, slug), body: stripMentions(r.body, slug), ...(r.draft && { draft: true }),
  })).json as { number?: number; html_url?: string } | undefined;
  if (created?.number && r.labels?.length) {
    await app.asInstallation(owner, repo, 'POST', `/repos/${owner}/${repo}/issues/${created.number}/labels`, { labels: r.labels })
      .catch((err) => console.warn(`github: could not apply autoLabel to ${owner}/${repo}#${created.number}: ${String(err)}`));
  }
  send(res, 201, { number: created?.number, url: created?.html_url });
}

async function editPullRequest(req: IncomingMessage, res: ServerResponse, app: GithubApp, owner: string, repo: string, number: number) {
  const r = await readJson(req);
  if (!closed(r, ['title', 'body']) || !nonEmpty(r.title) || typeof r.body !== 'string') return sendProblem(res, 400, 'need a non-empty title and a body, and no other fields');
  const slug = await app.slug();
  const edited = (await app.asInstallation(owner, repo, 'PATCH', `/repos/${owner}/${repo}/pulls/${number}`, { title: stripMentions(r.title, slug), body: stripMentions(r.body, slug) })).json as { html_url?: string } | undefined;
  if (!edited?.html_url) return sendProblem(res, 404, 'no such pull request');
  send(res, 200, { url: edited.html_url });
}

async function pullHead(res: ServerResponse, app: GithubApp, owner: string, repo: string, number: number) {
  const pr = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json as LivePrPayload | undefined;
  if (!pr) return sendProblem(res, 404, 'no such pull request');
  send(res, 200, { headSha: pr.head.sha, body: pr.body ?? '', ...(typeof pr.base?.repo?.private === 'boolean' && { private: pr.base.repo.private }) });
}

async function itemRoute(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, path: string): Promise<boolean> {
  const item = /^\/(issues|pulls)\/([^/]+)\/([^/]+)\/(\d+)(\/head)?$/.exec(path);
  if (!item) return false;
  const [, what, owner, repo, n, head] = item;
  if (head && (what !== 'pulls' || req.method !== 'GET')) return false;
  if (head) await pullHead(res, app, owner, repo, Number(n));
  else if (req.method === 'PATCH' && what === 'pulls') await editPullRequest(req, res, app, owner, repo, Number(n));
  else if (req.method !== 'GET') return false;
  else if (what === 'issues') await issueRoute(res, app, owner, repo, Number(n), baseFor(config.issueBase, owner, repo));
  else {
    const facts = await prFacts(app, owner, repo, Number(n));
    if (!facts) sendProblem(res, 404, 'no such pull request');
    else send(res, 200, { ...facts, feedback: await reviewFeedback(app, owner, repo, Number(n), facts.headSha) });
  }
  return true;
}

const githubDown = (err: unknown) => err instanceof RateLimited || (err instanceof GithubError && err.status >= 500);

async function mirrorPull(res: ServerResponse, app: GithubApp, states: States, [, owner, repo, n]: RegExpExecArray) {
  try {
    const pull = await states.read(app, owner, repo, Number(n));
    if (pull) send(res, 200, pull);
    else sendProblem(res, 404, `no pull request ${owner}/${repo}#${n}`);
  } catch (err) {
    const kept = githubDown(err) ? states.stored(owner, repo, Number(n)) : undefined;
    if (kept) {
      console.warn(`github: serving ${owner}/${repo}#${n} from ${kept.age}s ago; GitHub failed: ${(err as Error).message}`);
      res.setHeader('age', String(kept.age));
      res.setHeader('warning', '110 - "Response is Stale"');
      return send(res, 200, kept.pull);
    }
    if (err instanceof RateLimited) res.setHeader('retry-after', String(Math.ceil(err.retryAfterMs / 1000)));
    sendProblem(res, err instanceof NoInstallation ? 404 : err instanceof RateLimited ? 503 : err instanceof GithubError ? 502 : 500, (err as Error).message);
  }
}

function failureStatus(err: unknown): number {
  if (err instanceof SyntaxError) return 400;
  if (err instanceof NoInstallation) return 404;
  if (err instanceof RateLimited) return 503;
  if (err instanceof GithubError) return err.status >= 500 || err.status === 401 ? 502 : err.status;
  return 500;
}

async function postCommentRoute(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, target: Target) {
  const r = await readJson(req);
  if (!closed(r, ['body', 'requestId', 'sessionKey', 'kind']) || !nonEmpty(r.body) || !nonEmpty(r.requestId)) {
    return sendProblem(res, 400, 'need non-empty body and requestId, optional sessionKey/kind, and no other fields');
  }
  if (r.sessionKey !== undefined && !nonEmpty(r.sessionKey)) return sendProblem(res, 400, 'sessionKey must be a non-empty string');
  if (r.kind !== undefined && r.kind !== 'plan') return sendProblem(res, 400, 'kind must be "plan"');
  const out = await postIssueComment(app, target, { body: r.body, requestId: r.requestId, ...(r.sessionKey && { sessionKey: r.sessionKey }), ...(r.kind && { kind: r.kind }) }, config.publicBaseUrl);
  send(res, out.status, { id: out.id, url: out.url });
}

async function createRoute(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, path: string): Promise<boolean> {
  const issueComment = /^\/issues\/([\w.-]+)\/([\w.-]+)\/([1-9]\d*)\/comments$/.exec(path);
  if (issueComment) { await postCommentRoute(req, res, app, config, { owner: issueComment[1]!, repo: issueComment[2]!, number: Number(issueComment[3]) }); return true; }
  const m = /^\/pulls\/([\w.-]+)\/([\w.-]+)(?:\/([1-9]\d*)\/reviews)?$/.exec(path);
  if (!m) return false;
  const [, owner, repo, n] = m;
  await (n ? postReview(req, res, app, { owner, repo, number: Number(n) }) : openPullRequest(req, res, app, owner, repo));
  return true;
}

type RepoPayload = { default_branch?: string; language?: string | null; archived?: boolean };

async function repoInfoRoute(res: ServerResponse, app: GithubApp, config: ServiceConfig, owner: string, repo: string) {
  const rawRepo = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}`)).json as RepoPayload | undefined;
  if (!rawRepo) return sendProblem(res, 404, 'no such repository');
  const defaultBranch = rawRepo.default_branch ?? 'main';
  const openPulls = await listOpenPulls(app, owner, repo);
  send(res, 200, {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    defaultBranch,
    baseRef: baseFor(config.issueBase, owner, repo) ?? defaultBranch,
    language: typeof rawRepo.language === 'string' ? rawRepo.language : null,
    archived: Boolean(rawRepo.archived),
    openPulls,
  });
}

async function repoRoute(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, path: string): Promise<boolean> {
  if (req.method !== 'GET') return false;
  if (path === '/repos') { send(res, 200, { repos: await app.listInstallationRepos() }); return true; }
  const m = /^\/repos\/([\w.-]+)\/([\w.-]+)$/.exec(path);
  if (!m) return false;
  await repoInfoRoute(res, app, config, m[1]!, m[2]!);
  return true;
}

async function dispatchRequest(
  req: IncomingMessage,
  res: ServerResponse,
  app: GithubApp,
  config: ServiceConfig,
  states: States,
  events: ReturnType<typeof pullEventStream>,
) {
  const path = new URL(req.url ?? '', 'http://x').pathname;
  if (req.method === 'POST' && path === '/webhook') return await webhook(req, res, app, config, states);
  const get = req.method === 'GET' ? { '/git-credential': () => gitCredential(req, res, app), '/events': async () => { events.handle(req, res); } }[path] : undefined;
  if (get) return await get();
  const mirror = req.method === 'GET' ? MIRROR_PATH.exec(path) : null;
  if (mirror) return await mirrorPull(res, app, states, mirror);
  if (await repoRoute(req, res, app, config, path)) return;
  if (req.method === 'POST' && (await createRoute(req, res, app, config, path))) return;
  if (await alertRoute(req, res, app, (owner, repo) => baseFor(config.issueBase, owner, repo), path)) return;
  if (!(await itemRoute(req, res, app, config, path))) sendProblem(res, 404, 'not found');
}

/** GitHub App HTTP service: verifies webhooks and emits domain events, mirrors PR states, and proxies installation-scoped GitHub calls. */
export function createGithubService(app: GithubApp, config: ServiceConfig): Omit<App, 'stop'> & { stop(): void } {
  const states = pullStates(config.statesFile);
  const events = pullEventStream((fn) => states.subscribe(fn));
  return {
    stop: () => { events.stop(); },
    invokeAction: async (name, params, ctx) => {
      if (name === 'merge_pull_request') return mergePullRequest(app, config.autoMerge, params, { emit: config.emit, states });
      if (name === 'fanout_repos') return fanoutRepos(app, { distributorUrl: config.distributorUrl, fetch: config.fetch, now: config.now }, params, ctx?.trust);
      if (name === 'check_pr_mergeability' || name === 'check_pr_conflicts') return checkPrMergeability(app, { emit: config.emit, sleep: config.sleep, states }, params);
      return { ok: false, status: 404, detail: `unknown github trigger action: ${name}` };
    },
    handle: async (req, res) => {
      try {
        await dispatchRequest(req, res, app, config, states, events);
      } catch (err) {
        if (tooLarge(err)) return sendProblem(res, 413, 'body too large');
        if (err instanceof RateLimited) res.setHeader('retry-after', String(Math.ceil(err.retryAfterMs / 1000)));
        sendProblem(res, failureStatus(err), (err as Error).message);
      }
    },
  };
}
