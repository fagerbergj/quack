import type { IncomingMessage, ServerResponse } from 'node:http';
import { invocationRequest, sendProblem, serviceHttp, submitToSession, tooLarge, type App, type AppContext, type DomainEvent } from '@quack/sdk';
import { GithubError, NoInstallation, RateLimited, type GithubApp } from './app.ts';
import { allReviews, reviewFeedback } from './feedback.ts';
import { fixQueued, fixRefused, fixSteered, noticeFor, reviewQueued, reviewRefused, settled } from './notice.ts';
import { pullEventStream } from './events.ts';
import { MIRROR_PATH, pullOf, pullStates } from './pulls.ts';
import { waitingQueue, type WaitingStore } from './queue.ts';
import { staleReason } from './stale.ts';
import { sqliteWaiting } from './waiting-store.ts';
import { branchMoved, closedIssues, stripMentions, triggerFor, verifySignature, type Trigger } from './webhook.ts';
import { webhookEventFor } from './webhook-events.ts';
import { postIssueComment, resolvePendingPlanFromWebhook } from './plan-github.ts';

export type ServiceConfig = {
  webhookSecret: string;
  distributorUrl: string;
  /** Reaches the distributor; in the distributor's process it is an in-process call. */
  fetch?: typeof fetch;
  label: string;
  /** The agent that backs unattended triggers; it must be promoted (DEP-6). */
  agent: string;
  /** The agent that backs `/fix`; without it `/fix` is ignored, so a deployment opts in. */
  implementerAgent?: string;
  /** The branch `/implement` starts from; absent, the repository's default branch. */
  issueBase?: Record<string, string>;
  /** Where PR states persist; without it they live in memory and are re-read after a restart. */
  statesFile?: string;
  /** Where reviews and `/fix`es waiting for a busy session persist; without it they wait in memory and a restart drops them. */
  waiting?: WaitingStore;
  /** How often waiting work retries when no run-end event came; default 5 min. */
  queuePollMs?: number;
  queueTimers?: Parameters<typeof waitingQueue>[3];
  /** The run events the app hears; a run that ends retries that session's waiting work at once. */
  subscribe?: AppContext['subscribe'];
  /** Emits typed, trust-tagged GitHub domain events onto the distributor event stream for `@quack/schedules` triggers. */
  emit?: AppContext['emit'];
  /** `'legacy'` (default) runs built-in webhook trigger routing alongside event emission; `'events'` delegates routing entirely to event triggers. */
  webhookRouting?: 'legacy' | 'events';
  /** Optional public Quack UI origin used to link GitHub plan comments back to Plan Studio. */
  publicBaseUrl?: string;
};

const BACKOFF_CAP_MS = 30_000;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function fetchAgentStatus(distributorUrl: string, agent: string, doFetch: typeof fetch): Promise<string | undefined> {
  const res = await doFetch(`${distributorUrl}/agents`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { agents } = (await res.json()) as { agents: Array<{ name: string; status: string }> };
  const listed = agents.find((a) => a.name === agent);
  if (listed) return listed.status;
  // Profiles and aliases resolve via GET /agents/<name>; 404 is definitive, while 5xx/network errors retry.
  const detail = await doFetch(`${distributorUrl}/agents/${encodeURIComponent(agent)}`);
  if (detail.status === 404) return undefined;
  if (!detail.ok) throw new Error(`HTTP ${detail.status}`);
  const body = (await detail.json()) as { status?: unknown };
  return typeof body?.status === 'string' ? body.status : undefined;
}

// Throws unless the distributor lists `agent` as promoted (no unattended draft). Unreachable is retried with backoff, since compose starts both together.
export async function assertPromoted(distributorUrl: string, agent: string, sleep: (ms: number) => Promise<void> = pause, doFetch: typeof fetch = fetch): Promise<void> {
  let status: string | undefined;
  for (let delay = 1_000, done = false; !done; delay = Math.min(delay * 2, BACKOFF_CAP_MS)) {
    try {
      status = await fetchAgentStatus(distributorUrl, agent, doFetch);
      done = true;
    } catch {
      await sleep(delay);
    }
  }
  if (!status) throw new Error(`agent ${agent} is not registered with the distributor`);
  if (status !== 'promoted') throw new Error(`agent ${agent} is ${status}; only a promoted agent can back the unattended GitHub trigger`);
}

const { send, readBody: raw } = serviceHttp({ maxBody: 5 << 20 });
const EVENTS = new Set(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']);

const NAME = /^[\w.-]+$/;

/** owner/repo from a github.com URL such as https://github.com/acme/widgets(.git); undefined for any other host or a path that is not exactly a repository. */
export function ownerRepo(raw: string): { owner: string; repo: string } | undefined {
  try {
    const u = new URL(raw);
    const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
    const [owner, name] = parts;
    const repo = name?.replace(/\.git$/, '');
    if (u.hostname.toLowerCase() !== 'github.com' || parts.length !== 2 || !NAME.test(owner) || !repo || !NAME.test(repo)) return undefined;
    return { owner, repo };
  } catch {
    return undefined;
  }
}

// A request body that is an object with only declared fields; the contract closes its bodies.
const closed = (r: unknown, keys: string[]): r is Record<string, unknown> => typeof r === 'object' && r !== null && !Array.isArray(r) && Object.keys(r).every((k) => keys.includes(k));
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const readJson = async (req: IncomingMessage) => JSON.parse((await raw(req)).toString('utf8')) as unknown;

// Reviews posted per PR, and the runs already watched: a run is watched once, so no run notes twice.
type RunState = { posted: Map<string, number>; watched: Set<string> };
// Lowercased like the installation cache: the webhook and the session may case the same repository differently.
const prKey = (owner: string, repo: string, number: number) => `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
const baseFor = (bases: Record<string, string> | undefined, owner: string, repo: string) =>
  Object.entries(bases ?? {}).find(([r]) => r.toLowerCase() === `${owner}/${repo}`.toLowerCase())?.[1];

// Work still waits this long for a busy session before it is given up on.
const QUEUE_TTL_MS = 6 * 3600_000;

/** A review or `/fix` that starts a run: what the webhook submits, and what waits in the queue while the session is busy. */
type Queued = {
  sessionKey: string; agent: string; requestId: string; input: string; title: string; owner: string; repo: string; number: number; at: number;
  /** The opening-card data computed for the first submission. */ meta?: object;
  role: Trigger['role'];
  /** Set for a push input only: it is dropped once the app's last review is on this head. */ pushedHead?: string;
  /** What a run of this role already going is told instead; an implementer push carries only this. */ steer?: string;
};
type WorkQueue = ReturnType<typeof waitingQueue<Queued>>;

// One waiting review per PR, so a newer push or /review replaces an older one, and one push notice per branch; each /fix keeps its own delivery.
const queueKey = (q: Queued) => (q.role === 'reviewer' ? `${q.sessionKey} review` : q.pushedHead ? `${q.sessionKey} branch` : `${q.sessionKey} fix ${q.requestId}`);
const expired = (q: Queued) => Date.now() - q.at >= QUEUE_TTL_MS;
// A person's push, which only a running implementer hears: it never starts a run.
const notice = (q: Queued) => q.role === 'implementer' && !!q.pushedHead;
const submissionOf = (q: Queued) => ({ key: q.sessionKey, agent: q.agent, input: q.input, requestId: q.requestId, title: q.title, ...(q.meta && { meta: q.meta }) });
const unreachable = (err: unknown) => new Response(JSON.stringify({ detail: `the distributor is unreachable: ${String(err)}` }), { status: 503 });
const submit = (config: ServiceConfig, q: Queued) => submitToSession(config.distributorUrl, submissionOf(q), config.fetch).catch(unreachable);
const postedCount = (state: RunState, q: Queued) => state.posted.get(prKey(q.owner, q.repo, q.number)) ?? 0;

const midRun = (reason: string) => reason.includes('mid-run');
// A busy session or a distributor outage is worth waiting out; any other refusal never succeeds on retry.
const waits = (status: number, reason: string) => status >= 500 || (status === 409 && midRun(reason));
const refusedNote = (q: Queued, reason: string, issue?: boolean) => (q.role === 'reviewer' ? reviewRefused(reason) : fixRefused(reason, issue));
const comment = (app: GithubApp, q: { owner: string; repo: string; number: number }, body: string) =>
  app.asInstallation(q.owner, q.repo, 'POST', `/repos/${q.owner}/${q.repo}/issues/${q.number}/comments`, { body });
const problemOf = async (upstream: Response) => {
  const problem = (await upstream.json().catch(() => ({}))) as { detail?: string; error?: string };
  return problem.detail ?? problem.error ?? 'the distributor refused the run';
};

// Waits out a review run and says on the PR when it ended without a review. shortcut: a service restart drops the watch, so that run goes unannounced.
function watchRun(app: GithubApp, config: ServiceConfig, state: RunState, q: Queued, before: number) {
  if (state.watched.has(q.requestId)) return;
  state.watched.add(q.requestId);
  const { url, body } = invocationRequest(config.distributorUrl, submissionOf(q));
  void settled(url, { ...JSON.parse(body), wait: true }, config.fetch)
    .then((outcome) => noticeFor(outcome, postedCount(state, q) > before))
    .then(async (note) => { if (note) await comment(app, q, note); })
    .catch((err) => console.warn(`github: run watch for ${q.sessionKey} failed: ${String(err)}`));
}

// A refused start is answered where it was written, never dropped: a busy session or an outage queues it, anything else is said on the PR. Returns the webhook's status.
async function answerRefusal(app: GithubApp, t: Trigger, upstream: Response, queue: WorkQueue, queued: Queued): Promise<number> {
  const reason = await problemOf(upstream);
  // An issue's /implement mid-run is refused, not queued, as before.
  if (!waits(upstream.status, reason) || (t.issue && upstream.status === 409)) {
    await comment(app, queued, refusedNote(queued, reason, t.issue));
    return 200;
  }
  const prior = await queue.add(queueKey(queued), queued);
  // A replaced review was already announced; a new /fix instruction is worth saying again.
  const fresh = queued.role === 'reviewer' ? !prior : prior?.requestId !== queued.requestId;
  if (fresh && upstream.status === 409) await comment(app, queued, queued.role === 'reviewer' ? reviewQueued : fixQueued);
  return 202;
}

// Why a review input is dropped, or undefined. A person's request (no pushedHead) for a finished PR is answered on it; a push is dropped silently.
// shortcut: a crash between this comment and the queue's removal repeats it once on restart; the queue offers no remove-before-attempt.
async function dropReason(app: GithubApp, q: Queued): Promise<string | undefined> {
  if (q.role !== 'reviewer') return undefined;
  const stale = await staleReason(app, { owner: q.owner, repo: q.repo, number: q.number, head: q.pushedHead });
  if (!stale) return undefined;
  console.info(`github: dropped review input for ${q.sessionKey}: ${stale.why}`);
  if (stale.finished && !q.pushedHead) await comment(app, q, `No review started: this pull request is ${stale.finished}.`).catch((err) => console.warn(`github: could not say on ${q.sessionKey} that no review started: ${String(err)}`));
  return stale.why;
}

// Whether the session is mid-run as this item's agent: another agent's session answers 409, a missing one 404.
async function steering(config: ServiceConfig, q: Queued): Promise<boolean> {
  const res = await (config.fetch ?? fetch)(`${config.distributorUrl}/sessions/${encodeURIComponent(q.sessionKey)}/ping?agent=${encodeURIComponent(q.agent)}`).catch(() => undefined);
  const ping = res?.ok ? ((await res.json().catch(() => ({}))) as { status?: string; waitingOnHuman?: boolean }) : {};
  return ping.status === 'HealthyBusy' || ping.waitingOnHuman === true;
}

// Its own request id, per role: the session dedupes a resend, and neither the run that may follow nor the other role's steer of one push is deduped against it.
async function steer(config: ServiceConfig, q: Queued, input: string): Promise<boolean> {
  const { url, body } = invocationRequest(config.distributorUrl, { key: q.sessionKey, agent: q.agent, input, requestId: `${q.requestId}/steer/${q.role}` });
  const res = await (config.fetch ?? fetch)(url, { method: 'POST', body: JSON.stringify({ ...JSON.parse(body), whenBusy: 'steer' }) }).catch(unreachable);
  if (!res.ok) console.warn(`github: steer for ${q.sessionKey} refused (${res.status}): ${await problemOf(res)}`);
  return res.ok;
}

// One retry of queued work: done once it started or can never start. A session still busy, or a distributor outage, waits for the next try.
// A review push waits out a steered run too: once it ends, the head starts a run unless a review already covers it. An implementer's is done once heard.
async function startQueued(app: GithubApp, config: ServiceConfig, state: RunState, q: Queued): Promise<boolean> {
  if (await dropReason(app, q)) return true;
  if (q.steer && (await steering(config, q))) {
    // Past the queue's age limit a steer is given up on, refused or not; a person's push notice goes silently.
    if (expired(q)) return (notice(q) || (await comment(app, q, refusedNote(q, 'the steered run did not finish in 6 hours'))), true);
    return (await steer(config, q, q.steer)) && q.role === 'implementer';
  }
  // A person's push to a branch no implementer works on any more starts nothing.
  if (notice(q)) return true;
  const before = postedCount(state, q);
  const upstream = await submit(config, q);
  if (upstream.ok && q.role === 'reviewer') watchRun(app, config, state, q, before);
  if (upstream.ok) return true;
  const reason = await problemOf(upstream);
  const waiting = waits(upstream.status, reason);
  if (waiting && !expired(q)) return false;
  await comment(app, q, refusedNote(q, waiting ? 'the running agent did not finish in 6 hours' : reason));
  return true;
}

type States = ReturnType<typeof pullStates>;

// A close or reopen only updates the PR's mirrored state; it never starts a run.
function recordState(states: States, event: string | undefined, p: Record<string, any>): boolean {
  const pr = p.pull_request;
  if (event !== 'pull_request' || !pr || !['closed', 'reopened'].includes(p.action)) return false;
  states.write(p.repository.full_name, pullOf(pr), p.action);
  return true;
}

const queuedOf = (t: Trigger, agent: string, requestId: string): Queued =>
  ({ sessionKey: t.sessionKey, agent, requestId, input: t.input, title: t.title, owner: t.repo.owner, repo: t.repo.name, number: t.number, at: Date.now(), role: t.role, pushedHead: t.pushedHead, steer: t.steer });

// A person's push while the implementer works is queued for the sweep to steer; its own pushes and an idle implementer leave it alone.
async function steerImplementer(app: GithubApp, config: ServiceConfig, queue: WorkQueue, event: string | undefined, hook: Record<string, any>, requestId: string): Promise<boolean> {
  if (!config.implementerAgent || event !== 'pull_request' || hook.action !== 'synchronize') return false;
  const t = branchMoved(event, hook, `${await app.slug()}[bot]`);
  const q = t && queuedOf(t, config.implementerAgent, requestId);
  if (!q || !(await steering(config, q))) return false;
  await queue.add(queueKey(q), q);
  return true;
}

async function queueSteer(app: GithubApp, queue: WorkQueue, q: Queued) {
  const prior = await queue.add(queueKey(q), q);
  if (q.role === 'implementer' && !prior) await comment(app, q, fixSteered).catch((err) => console.warn(`github: could not say on ${q.sessionKey} that /fix was steered: ${String(err)}`));
}

async function dispatchLegacyWebhook(
  res: ServerResponse, app: GithubApp, config: ServiceConfig, state: RunState, queue: WorkQueue,
  event: string | undefined, hook: Record<string, unknown>, delivery: string,
) {
  // The delivery id is the request id, so a redelivery of the same event never starts a second run.
  const requestId = `github-delivery:${delivery}`;
  // Best effort: a missed steer costs a hint, since deliver refuses a stale head anyway, while a throw here would fail the review below.
  const moved = await steerImplementer(app, config, queue, event, hook, requestId).catch((err) => (console.warn(`github: could not check whether a person moved the branch: ${String(err)}`), false));
  const trigger = triggerFor(event, hook, config.label);
  const agent = trigger?.role === 'implementer' ? config.implementerAgent : config.agent;
  if (!trigger || !agent) return moved ? send(res, 202, { queued: true }) : send(res, 200, { ignored: true });
  const queued = queuedOf(trigger, agent, requestId);
  const dropped = await dropReason(app, queued);
  if (dropped) return send(res, 200, { session: trigger.sessionKey, dropped });
  queued.meta = await invocationMeta(app, trigger.repo.owner, trigger.repo.name, trigger.number);
  // The queue's retry sends the steer: review pushes before a retry coalesce into one for the newest head, and each /fix is said once.
  if (queued.steer && (await steering(config, queued))) return (await queueSteer(app, queue, queued), send(res, 202, { session: trigger.sessionKey, queued: true }));
  const before = postedCount(state, queued);
  const upstream = await submit(config, queued);
  // The unreviewed-run note is about reviews; a fix run ends in its own approval.
  if (upstream.ok && trigger.role === 'reviewer') watchRun(app, config, state, queued, before);
  if (upstream.ok) return send(res, 202, { session: trigger.sessionKey, status: upstream.status });
  const status = await answerRefusal(app, trigger, upstream, queue, queued);
  send(res, status, { session: trigger.sessionKey, status: upstream.status, ...(status === 202 ? { queued: true } : { noticed: true }) });
}

function prEnrichmentFields(pr: Record<string, unknown>): Record<string, unknown> {
  const user = pr.user as { login?: unknown } | undefined;
  const base = pr.base as { ref?: unknown } | undefined;
  const author = typeof user?.login === 'string' ? user.login : '';
  const labels = Array.isArray(pr.labels)
    ? pr.labels.map((l) => (typeof (l as { name?: unknown })?.name === 'string' ? (l as { name: string }).name : '')).filter(Boolean)
    : undefined;
  return {
    ...(author && { author, isDependabot: author.toLowerCase() === 'dependabot[bot]' }),
    ...(typeof pr.state === 'string' && { state: pr.state }),
    ...(typeof pr.draft === 'boolean' && { draft: pr.draft }),
    ...(typeof pr.title === 'string' && { title: pr.title }),
    ...(typeof base?.ref === 'string' && { baseRef: base.ref }),
    ...(labels && { labels }),
    ...(typeof pr.html_url === 'string' && pr.html_url && { url: pr.html_url }),
  };
}

// Best-effort PR lookup for check_suite webhooks, whose pull_requests stubs omit author, state, title, and labels.
async function enrichChecksCompleted(app: GithubApp, event: DomainEvent): Promise<DomainEvent> {
  const { owner, repo, number } = event.data;
  if (typeof owner !== 'string' || !owner || typeof repo !== 'string' || !repo || typeof number !== 'number') return event;
  try {
    const pr = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json;
    if (!pr || typeof pr !== 'object' || Array.isArray(pr)) return event;
    return { ...event, data: { ...event.data, ...prEnrichmentFields(pr as Record<string, unknown>) } };
  } catch (err) {
    console.warn(`github: could not enrich check_suite for ${owner}/${repo}#${number}: ${String(err)}`);
    return event;
  }
}

async function webhook(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, state: RunState, states: States, queue: WorkQueue) {
  const body = await raw(req);
  if (!verifySignature(config.webhookSecret, body, req.headers['x-hub-signature-256'] as string | undefined)) return send(res, 401, { error: 'bad signature' });
  const event = req.headers['x-github-event'] as string | undefined;
  const hook = JSON.parse(body.toString('utf8'));
  const delivery = String(req.headers['x-github-delivery'] ?? '');
  // Consumers deduplicate at-least-once deliveries on stable `github:<delivery>` ids; switch to webhookRouting="events" when moving legacy PR triggers to schedules.
  const rawEvent = webhookEventFor(event, hook, delivery);
  const domainEvent = rawEvent?.type === 'github.pr.checks_completed' ? await enrichChecksCompleted(app, rawEvent) : rawEvent;
  const planDecision = await resolvePendingPlanFromWebhook(app, config, domainEvent);
  if (planDecision) return send(res, 202, { session: planDecision.session, planDecision: planDecision.choice });
  if (domainEvent) config.emit?.(domainEvent);
  if (recordState(states, event, hook)) return send(res, 200, { recorded: true });
  if (config.webhookRouting === 'events') return send(res, domainEvent ? 202 : 200, domainEvent ? { emitted: domainEvent.type } : { ignored: true });
  await dispatchLegacyWebhook(res, app, config, state, queue, event, hook, delivery);
}

// The token a session pushes with: for the named repository only, contents: write only (no workflows), and never stored by an intermediary.
async function gitCredential(req: IncomingMessage, res: ServerResponse, app: GithubApp) {
  const target = ownerRepo(new URL(req.url ?? '', 'http://x').searchParams.get('url') ?? '');
  if (!target) return sendProblem(res, 404, 'not a github.com repository');
  const { token, expiresAt } = await app.credentialFor(target.owner, target.repo);
  res.setHeader('cache-control', 'no-store');
  send(res, 200, { username: 'x-access-token', token, expiresAt });
}

// The marker keeps the text it had as `deliveryId`, so reviews already on GitHub still dedupe.
const deliveryMark = (requestId: string) => `\n\n<!-- quack-delivery: ${encodeURIComponent(requestId)} -->`;

type Target = { owner: string; repo: string; number: number };
type Comment = { path: string; line: number; body: string };
const REVIEW_KEYS = ['event', 'body', 'comments', 'commitId', 'fallbackBody', 'requestId'];
const isComment = (c: unknown): c is Comment => closed(c, ['path', 'line', 'body']) && typeof c.path === 'string' && Number.isInteger(c.line) && typeof c.body === 'string';

function reviewRequest(r: unknown) {
  if (!closed(r, REVIEW_KEYS) || !EVENTS.has(String(r.event)) || !nonEmpty(r.body) || !nonEmpty(r.requestId)) return undefined;
  if (r.comments !== undefined && !(Array.isArray(r.comments) && r.comments.every(isComment))) return undefined;
  if ([r.commitId, r.fallbackBody].some((v) => v !== undefined && typeof v !== 'string')) return undefined;
  return { event: r.event as string, body: r.body, requestId: r.requestId, comments: (r.comments ?? []) as Comment[], commitId: r.commitId as string | undefined, fallbackBody: r.fallbackBody as string | undefined };
}

// Whether a GitHub object was authored by this app's bot, case-insensitively.
const isBot = (v: any, slug: string) => String(v?.user?.login).toLowerCase() === `${slug}[bot]`.toLowerCase();

// The review a request already posted, found by the mark in its body: a retry after a lost answer or a crash posts nothing twice. Also hands back the PR's whole review list, so the caller need not refetch it.
async function postedBefore(app: GithubApp, t: Target, slug: string, mark: string): Promise<{ repeat: any; earlier: any[] }> {
  const reviews = await allReviews(app, t.owner, t.repo, `/repos/${t.owner}/${t.repo}/pulls/${t.number}`, Infinity);
  return { repeat: reviews.find((v) => isBot(v, slug) && String(v.body ?? '').includes(mark.trim())), earlier: reviews };
}

const MINIMIZE_OUTDATED = 'mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: OUTDATED }) { minimizedComment { isMinimized } } }';

// The bot's own earlier reviews are outdated once a new one posts; best-effort, since the new review is what counts.
async function minimizeOutdated(app: GithubApp, t: Target, slug: string, earlier: any[], id: unknown) {
  const items = earlier.filter((v) => isBot(v, slug) && typeof v.node_id === 'string' && v.node_id && v.id !== id && String(v.body ?? '').trim());
  await Promise.all(items.map((v) => app.asInstallation(t.owner, t.repo, 'POST', '/graphql', { query: MINIMIZE_OUTDATED, variables: { id: v.node_id } })
    .then(({ json }) => { if (json?.errors) console.warn(`could not minimize review ${v.id}: ${json.errors[0]?.message ?? 'unknown error'}`); })
    .catch((err) => console.warn(`could not minimize review ${v.id}:`, err))));
}

const FULL_SHA = /^[0-9a-f]{40}$/;
type ReviewRequest = NonNullable<ReturnType<typeof reviewRequest>>;

// Runs after the repeat lookup, not in reviewRequest: a repeat answers the first post whatever its commitId.
// The post's author rule, decided from the PR as GitHub has it right before the post; undefined once a refusal is sent.
async function livePull(res: ServerResponse, app: GithubApp, t: Target, slug: string, r: ReviewRequest): Promise<{ own: boolean } | undefined> {
  if (r.commitId !== undefined && !FULL_SHA.test(r.commitId)) return void sendProblem(res, 400, 'commitId must be a full 40-character lowercase sha');
  if (r.commitId === undefined && r.event === 'COMMENT') return { own: false }; // GitHub takes a comment from anyone, so no read.
  const pr = (await app.asInstallation(t.owner, t.repo, 'GET', `/repos/${t.owner}/${t.repo}/pulls/${t.number}`)).json;
  if (r.commitId !== undefined) {
    if (!pr) return void sendProblem(res, 404, 'no such pull request');
    const liveHead = pr.head.sha;
    if (liveHead !== r.commitId) return void sendProblem(res, 409, `commitId ${r.commitId} is not the live head of ${t.owner}/${t.repo}#${t.number}; the live head is ${liveHead}`, { liveHead });
  }
  return { own: r.event !== 'COMMENT' && isBot(pr, slug) };
}

// Posts a review the session sealed and checked; the session never holds an API token. A repeat of a `requestId` returns the first post, whatever else it carries.
async function postReview(req: IncomingMessage, res: ServerResponse, app: GithubApp, state: RunState, t: Target) {
  const r = reviewRequest(await readJson(req));
  if (!r) return sendProblem(res, 400, 'need event (APPROVE|REQUEST_CHANGES|COMMENT), a non-empty body and requestId, with comments as { path, line, body } and no other fields');
  const slug = await app.slug();
  const path = `/repos/${t.owner}/${t.repo}/pulls/${t.number}/reviews`;
  const mark = deliveryMark(r.requestId);
  const key = prKey(t.owner, t.repo, t.number);
  const count = () => state.posted.set(key, (state.posted.get(key) ?? 0) + 1);
  const { repeat, earlier } = await postedBefore(app, t, slug, mark);
  if (repeat) return (count(), send(res, 200, { id: repeat.id, url: repeat.html_url }));
  const live = await livePull(res, app, t, slug, r);
  if (!live) return;
  // GitHub refuses an approve or request-changes from a pull request's author, and the implementer opens pull requests as this app.
  const { own } = live;
  const lead = own ? `**Verdict: ${r.event === 'APPROVE' ? 'approve' : 'request changes'}.** GitHub does not take this verdict from a pull request's own author, so it is posted as a comment.\n\n` : '';
  const post = (body: string, inline: Comment[]) => app.asInstallation(t.owner, t.repo, 'POST', path, {
    event: own ? 'COMMENT' : r.event, body: stripMentions(lead + body, slug) + mark, ...(r.commitId ? { commit_id: r.commitId } : {}),
    ...(inline.length ? { comments: inline.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: stripMentions(c.body, slug) })) } : {}),
  });
  // GitHub answers 422 when an inline line is off the diff; only then does the review go as written, findings in the body. Outages are the caller's to retry.
  const { json } = await post(r.body, r.comments).catch((err) => {
    if (!r.comments.length || !(err instanceof GithubError) || err.status !== 422) throw err;
    return post(r.fallbackBody ?? r.body, []);
  });
  count();
  await minimizeOutdated(app, t, slug, earlier, json?.id);
  send(res, 201, { id: json?.id, url: json?.html_url });
}

// Issues a description says it closes ("closes #12", "fixes #3"): the promises a review checks.

const MAX_CHECK_PAGES = 10;

// Every check run, page by page: a failing check past the first page must still reach the verdict gate.
async function checkRuns(app: GithubApp, owner: string, repo: string, sha: string): Promise<any[]> {
  const runs: any[] = [];
  for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
    const batch = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`)).json?.check_runs ?? [];
    runs.push(...batch);
    if (batch.length < 100) return runs;
  }
  throw new Error(`more than ${MAX_CHECK_PAGES * 100} check runs on ${sha}; refusing to review against a partial CI result`);
}

// A deleted issue answers 410 (a missing one 404, which reads as no body): either is no linked issue, not a failed read.
const gone = (err: unknown) => {
  if (err instanceof GithubError && err.status === 410) return undefined;
  throw err;
};

/** What a review needs to know about a pull request, read with the app's token on the session's behalf. */
async function prFacts(app: GithubApp, owner: string, repo: string, number: number) {
  const pr = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json;
  if (!pr) return undefined;
  const checks = { check_runs: await checkRuns(app, owner, repo, pr.head.sha) };
  const closes = closedIssues(pr.body);
  const issues = await Promise.all(closes.map((n) => app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/issues/${n}`).then((r) => r.json, gone)));
  return {
    owner, repo, number, title: pr.title, body: pr.body ?? '', author: pr.user?.login,
    state: pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
    headSha: pr.head.sha, headRef: pr.head.ref, baseRef: pr.base.ref, headRepo: pr.head.repo?.full_name ?? '',
    checks: (checks?.check_runs ?? []).map((c: any) => ({ name: c.name, status: c.status, conclusion: c.conclusion })),
    linkedIssues: issues.filter(Boolean).map((i: any) => ({ number: i.number, title: i.title, body: i.body ?? '' })),
  };
}

// An issue the session may implement: its text, labels and the branch to cut from.
async function issueRoute(res: ServerResponse, app: GithubApp, owner: string, repo: string, number: number, base?: string) {
  const issue = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/issues/${number}`)).json;
  if (!issue || issue.pull_request) return sendProblem(res, 404, 'no such issue');
  const baseRef = base ?? (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}`)).json?.default_branch;
  send(res, 200, { owner, repo, number, title: issue.title, body: issue.body ?? '', author: issue.user?.login ?? null, state: issue.state, labels: (issue.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name)), baseRef });
}

type OpenPrBody = { head: string; base: string; title: string; body: string; draft?: boolean; labels?: string[] };

function parseOpenPrBody(r: unknown): OpenPrBody | undefined {
  if (!closed(r, ['head', 'base', 'title', 'body', 'draft', 'labels'])) return undefined;
  if (!nonEmpty(r.head) || !nonEmpty(r.base) || !nonEmpty(r.title) || typeof r.body !== 'string') return undefined;
  if (r.draft !== undefined && typeof r.draft !== 'boolean') return undefined;
  if (r.labels !== undefined && (!Array.isArray(r.labels) || !r.labels.every(nonEmpty))) return undefined;
  return r as OpenPrBody;
}

// Opens the pull request a session pushed a branch for, after its approval or rubric pass; the session never holds the token.
async function openPullRequest(req: IncomingMessage, res: ServerResponse, app: GithubApp, owner: string, repo: string) {
  const r = parseOpenPrBody(await readJson(req));
  if (!r) return sendProblem(res, 400, 'need head, base, a non-empty title, a body, optional draft boolean and labels array, and no other fields');
  const slug = await app.slug();
  const payload = { head: r.head, base: r.base, title: stripMentions(r.title, slug), body: stripMentions(r.body, slug), ...(r.draft && { draft: true }) };
  const { json } = await app.asInstallation(owner, repo, 'POST', `/repos/${owner}/${repo}/pulls`, payload);
  if (json?.number && r.labels?.length) {
    await app.asInstallation(owner, repo, 'POST', `/repos/${owner}/${repo}/issues/${json.number}/labels`, { labels: r.labels }).catch((err) => {
      console.warn(`github: could not apply autoLabel to ${owner}/${repo}#${json.number}: ${String(err)}`);
    });
  }
  send(res, 201, { number: json?.number, url: json?.html_url });
}

// Rewrites a pull request's title and body from the description its approver saw; the session never holds the token.
async function editPullRequest(req: IncomingMessage, res: ServerResponse, app: GithubApp, owner: string, repo: string, number: number) {
  const r = await readJson(req);
  if (!closed(r, ['title', 'body']) || !nonEmpty(r.title) || typeof r.body !== 'string') return sendProblem(res, 400, 'need a non-empty title and a body, and no other fields');
  const slug = await app.slug();
  const { json } = await app.asInstallation(owner, repo, 'PATCH', `/repos/${owner}/${repo}/pulls/${number}`, { title: stripMentions(r.title, slug), body: stripMentions(r.body, slug) });
  // GitHub's 404 comes back as no body; a vanished pull request is not an edit.
  if (!json?.html_url) return sendProblem(res, 404, 'no such pull request');
  send(res, 200, { url: json.html_url });
}

// The live head and description alone: one read, for callers that only check whether the PR moved.
async function pullHead(res: ServerResponse, app: GithubApp, owner: string, repo: string, number: number) {
  const pr = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json;
  if (!pr) return sendProblem(res, 404, 'no such pull request');
  send(res, 200, {
    headSha: pr.head.sha, body: pr.body ?? '',
    ...(typeof pr.base?.repo?.private === 'boolean' && { private: pr.base.repo.private }),
  });
}

// /issues|pulls/{owner}/{repo}/{n}: GET reads either, PATCH edits a pull request, GET .../head reads a PR's head; false when the path or method is none of these.
async function itemRoute(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, path: string): Promise<boolean> {
  const item = /^\/(issues|pulls)\/([^/]+)\/([^/]+)\/(\d+)(\/head)?$/.exec(path);
  if (!item) return false;
  const [, what, owner, repo, n, head] = item;
  if (head && (what !== 'pulls' || req.method !== 'GET')) return false;
  if (head) await pullHead(res, app, owner, repo, Number(n));
  else if (req.method === 'PATCH' && what === 'pulls') await editPullRequest(req, res, app, owner, repo, Number(n));
  else if (req.method !== 'GET') return false;
  else if (what === 'issues') await issueRoute(res, app, owner, repo, Number(n), baseFor(config.issueBase, owner, repo));
  else await pullRequest(res, app, owner, repo, Number(n));
  return true;
}

async function pullRequest(res: ServerResponse, app: GithubApp, owner: string, repo: string, number: number) {
  const facts = await prFacts(app, owner, repo, number);
  if (!facts) return sendProblem(res, 404, 'no such pull request');
  send(res, 200, { ...facts, feedback: await reviewFeedback(app, owner, repo, number, facts.headSha) });
}

/** The opening card's data, sent beside the input and never in it. shortcut: the first 100 files; a longer diff shows its first page. */
export async function invocationMeta(app: GithubApp, owner: string, repo: string, number: number): Promise<object | undefined> {
  try {
    const facts = await prFacts(app, owner, repo, number);
    if (!facts) return undefined;
    const files = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}/files?per_page=100`)).json ?? [];
    return {
      id: facts.headSha, title: facts.title, body: facts.body, headSha: facts.headSha, headRef: facts.headRef, baseRef: facts.baseRef,
      files: files.map((f: any) => ({ path: f.filename, additions: f.additions, deletions: f.deletions })),
      checks: facts.checks,
      linked: facts.linkedIssues.map((i: any) => ({ number: i.number, title: i.title })),
    };
  } catch (err) {
    console.warn(`github: no opening-card data for ${owner}/${repo}#${number}: ${String(err)}`);
    return undefined;
  }
}

const githubDown = (err: unknown) => err instanceof RateLimited || (err instanceof GithubError && err.status >= 500);

// A GitHub outage answers with the stored copy, marked stale per RFC 9111 (Age, Warning 110), so a badge outlasts the blip.
function sendStale(res: ServerResponse, kept: { pull: unknown; age: number }, what: string, err: unknown) {
  console.warn(`github: serving ${what} from ${kept.age}s ago; GitHub failed: ${(err as Error).message}`);
  res.setHeader('age', String(kept.age));
  res.setHeader('warning', '110 - "Response is Stale"');
  send(res, 200, kept.pull);
}

// GitHub's "Get a pull request", cut to the Pull subset and served from the store while fresh.
async function mirrorPull(res: ServerResponse, app: GithubApp, states: States, [, owner, repo, n]: RegExpExecArray) {
  try {
    const pull = await states.read(app, owner, repo, Number(n));
    if (pull) send(res, 200, pull);
    else sendProblem(res, 404, `no pull request ${owner}/${repo}#${n}`);
  } catch (err) {
    const kept = githubDown(err) ? states.stored(owner, repo, Number(n)) : undefined;
    if (kept) return sendStale(res, kept, `${owner}/${repo}#${n}`, err);
    if (err instanceof RateLimited) res.setHeader('retry-after', String(Math.ceil(err.retryAfterMs / 1000)));
    sendProblem(res, err instanceof NoInstallation ? 404 : err instanceof RateLimited ? 503 : err instanceof GithubError ? 502 : 500, (err as Error).message);
  }
}

// By cause, so a caller retries only what can succeed: GitHub's refusals keep their status, its outages are a bad gateway, a rate limit is 503, a fault here is 500.
function failureStatus(err: unknown): number {
  if (err instanceof SyntaxError) return 400;
  if (err instanceof NoInstallation) return 404;
  if (err instanceof RateLimited) return 503;
  // A 401 is the app's own credential failing upstream, not the caller's.
  if (err instanceof GithubError) return err.status >= 500 || err.status === 401 ? 502 : err.status;
  return 500;
}

// POST /issues/{owner}/{repo}/{number}/comments posts an idempotent issue comment (e.g. a sealed implementation plan).
async function postCommentRoute(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, target: { owner: string; repo: string; number: number }) {
  const r = await readJson(req);
  if (!closed(r, ['body', 'requestId', 'sessionKey', 'kind']) || !nonEmpty(r.body) || !nonEmpty(r.requestId)) {
    return sendProblem(res, 400, 'need non-empty body and requestId, optional sessionKey/kind, and no other fields');
  }
  if (r.sessionKey !== undefined && !nonEmpty(r.sessionKey)) return sendProblem(res, 400, 'sessionKey must be a non-empty string');
  if (r.kind !== undefined && r.kind !== 'plan') return sendProblem(res, 400, 'kind must be "plan"');
  const out = await postIssueComment(
    app,
    target,
    { body: r.body, requestId: r.requestId, ...(r.sessionKey && { sessionKey: r.sessionKey }), ...(r.kind && { kind: r.kind }) },
    config.publicBaseUrl,
  );
  send(res, out.status, { id: out.id, url: out.url });
}

// POST /pulls/{owner}/{repo} opens a pull request; POST /pulls/{owner}/{repo}/{number}/reviews posts a review; POST /issues/{owner}/{repo}/{number}/comments posts a comment.
async function createRoute(req: IncomingMessage, res: ServerResponse, app: GithubApp, config: ServiceConfig, state: RunState, path: string): Promise<boolean> {
  const issueComment = /^\/issues\/([\w.-]+)\/([\w.-]+)\/([1-9]\d*)\/comments$/.exec(path);
  if (issueComment) {
    await postCommentRoute(req, res, app, config, { owner: issueComment[1]!, repo: issueComment[2]!, number: Number(issueComment[3]) });
    return true;
  }
  const m = /^\/pulls\/([\w.-]+)\/([\w.-]+)(?:\/([1-9]\d*)\/reviews)?$/.exec(path);
  if (!m) return false;
  const [, owner, repo, n] = m;
  await (n ? postReview(req, res, app, state, { owner, repo, number: Number(n) }) : openPullRequest(req, res, app, owner, repo));
  return true;
}

/** `resume` re-arms the work a restart found in the store; `stop` ends the retry timer; `sweep` retries waiting work now. */
export function createGithubService(app: GithubApp, config: ServiceConfig): App & { resume(): void; stop(): void; sweep(): Promise<void> } {
  if (config.webhookRouting === 'events' && !config.emit) throw new Error('github: webhookRouting="events" requires emit to be wired');
  const state: RunState = { posted: new Map(), watched: new Set() };
  const states = pullStates(config.statesFile);
  const events = pullEventStream(states.subscribe);
  const queue = waitingQueue<Queued>(config.waiting ?? sqliteWaiting(':memory:'), (_key, q) => startQueued(app, config, state, q), config.queuePollMs, config.queueTimers);
  const unsubscribe = config.subscribe?.((session, event) => {
    if (event.type === 'run.ended') void queue.retry(session).catch((err) => console.warn(`github: retry after ${session} ended failed: ${String(err)}`));
  });
  const stop = () => { unsubscribe?.(); queue.stop(); events.stop(); };
  return { resume: queue.resume, stop, sweep: queue.sweep, handle: async (req, res) => {
    try {
      const path = new URL(req.url ?? '', 'http://x').pathname;
      if (req.method === 'POST' && path === '/webhook') return await webhook(req, res, app, config, state, states, queue);
      const get = req.method === 'GET' ? { '/git-credential': () => gitCredential(req, res, app), '/events': () => events.handle(req, res) }[path] : undefined;
      if (get) return await get();
      const mirror = req.method === 'GET' ? MIRROR_PATH.exec(path) : null;
      if (mirror) return await mirrorPull(res, app, states, mirror);
      if (req.method === 'POST' && (await createRoute(req, res, app, config, state, path))) return;
      if (!(await itemRoute(req, res, app, config, path))) sendProblem(res, 404, 'not found');
    } catch (err) {
      if (tooLarge(err)) return sendProblem(res, 413, 'body too large');
      if (err instanceof RateLimited) res.setHeader('retry-after', String(Math.ceil(err.retryAfterMs / 1000)));
      sendProblem(res, failureStatus(err), (err as Error).message);
    }
  } };
}
