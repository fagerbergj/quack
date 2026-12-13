import type { DomainEvent } from '@quack/sdk';
import type { GithubApp } from './app.ts';
import { stripMentions } from './webhook.ts';

type PlanAction = {
  owner: string;
  repo: string;
  fullRepo: string;
  number: number;
  actor: string;
  choice: 'approve' | 'reject';
  reason?: string;
};

type AskSummary = {
  id: string;
  type: string;
  state: string;
  toolCall?: { tool?: string };
};

const commentMark = (requestId: string) => `\n\n<!-- quack-comment: ${encodeURIComponent(requestId)} -->`;
const PLAN_TAG = '<!-- quack-plan -->';
const MINIMIZE_COMMENT = 'mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: OUTDATED }) { minimizedComment { isMinimized } } }';

type IssueComment = { id?: number; node_id?: string; html_url?: string; body?: string; user?: { login?: string } };

const isBotComment = (c: IssueComment, slug: string) => String(c.user?.login ?? '').toLowerCase() === `${slug}[bot]`.toLowerCase();

/** Best-effort GraphQL minimize for outdated bot comments or reviews. */
export async function minimizeNodes(app: GithubApp, target: { owner: string; repo: string }, items: Array<{ id?: number; node_id?: string }>, label: string) {
  await Promise.all(items.map((c) => app.asInstallation(target.owner, target.repo, 'POST', '/graphql', { query: MINIMIZE_COMMENT, variables: { id: c.node_id } })
    .then(({ json }) => { const g = json as { errors?: Array<{ message?: string }> } | undefined; if (g?.errors) console.warn(`${label} ${c.id}: ${g.errors[0]?.message ?? 'unknown error'}`); })
    .catch((err) => console.warn(`${label} ${c.id}:`, err))));
}

async function minimizeEarlierPlans(app: GithubApp, target: { owner: string; repo: string }, slug: string, earlier: IssueComment[], keepId: unknown) {
  const outdated = earlier.filter((c) => isBotComment(c, slug) && typeof c.node_id === 'string' && c.node_id && c.id !== keepId && typeof c.body === 'string' && c.body.includes(PLAN_TAG));
  await minimizeNodes(app, target, outdated, 'github: could not minimize plan comment');
}

function studioLink(publicBaseUrl: string | undefined, sessionKey: string | undefined): string {
  if (!publicBaseUrl || !sessionKey) return '';
  return `\n\n[Open in Quack Studio](${publicBaseUrl.replace(/\/+$/, '')}/#/s/${encodeURIComponent(sessionKey)})`;
}

/** Posts an idempotent issue comment (deduped by hidden `quack-comment` marker) with optional Quack Studio link; `kind: 'plan'` minimizes earlier bot plan comments as outdated. */
export async function postIssueComment(
  app: GithubApp,
  target: { owner: string; repo: string; number: number },
  input: { body: string; requestId: string; sessionKey?: string; kind?: 'plan' },
  publicBaseUrl?: string,
): Promise<{ status: 200 | 201; id: number | undefined; url: string | undefined }> {
  const mark = commentMark(input.requestId);
  const path = `/repos/${target.owner}/${target.repo}/issues/${target.number}/comments`;
  const existing = ((await app.asInstallation(target.owner, target.repo, 'GET', `${path}?per_page=100`)).json ?? []) as IssueComment[];
  const repeat = existing.find((c) => typeof c.body === 'string' && c.body.includes(mark));
  if (repeat) return { status: 200, id: repeat.id, url: repeat.html_url };
  const slug = await app.slug();
  const planTag = input.kind === 'plan' ? `\n${PLAN_TAG}` : '';
  const body = stripMentions(input.body, slug) + studioLink(publicBaseUrl, input.sessionKey) + planTag + mark;
  const created = (await app.asInstallation(target.owner, target.repo, 'POST', path, { body })).json as IssueComment | undefined;
  if (input.kind === 'plan') await minimizeEarlierPlans(app, target, slug, existing, created?.id);
  return { status: 201, id: created?.id, url: created?.html_url };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function parseIssueCommentAction(d: Record<string, unknown>): PlanAction | undefined {
  if (d.isPr !== false || d.trusted !== true || d.state !== 'open') return undefined;
  const cmd = str(d.command);
  const num = Number(d.number);
  const [owner, repo, fullRepo] = [str(d.owner), str(d.repo), str(d.fullRepo)];
  if (!owner || !repo || !fullRepo || !Number.isInteger(num) || num <= 0) return undefined;
  const actor = str(d.author) || 'reviewer';
  if (cmd === '/approve' || cmd === '/implement') return { owner, repo, fullRepo, number: num, actor, choice: 'approve' };
  if (cmd === '/revise' || cmd === '/reject') {
    const instruction = str(d.instruction).trim();
    return { owner, repo, fullRepo, number: num, actor, choice: 'reject', reason: instruction || 'Changes requested from GitHub.' };
  }
  return undefined;
}

function parseIssueLabelAction(d: Record<string, unknown>): PlanAction | undefined {
  if (d.label !== 'quack:implement' || d.state !== 'open') return undefined;
  const num = Number(d.number);
  const [owner, repo, fullRepo] = [str(d.owner), str(d.repo), str(d.fullRepo)];
  if (!owner || !repo || !fullRepo || !Number.isInteger(num) || num <= 0) return undefined;
  return { owner, repo, fullRepo, number: num, actor: str(d.actor) || 'reviewer', choice: 'approve' };
}

/** Extracts a GitHub-originated plan approval or revision command from a verified domain event. */
export function parsePlanAction(event: DomainEvent | undefined): PlanAction | undefined {
  if (!event) return undefined;
  const d = event.data as Record<string, unknown>;
  if (event.type === 'github.issue_comment') return parseIssueCommentAction(d);
  if (event.type === 'github.issue.labeled') return parseIssueLabelAction(d);
  return undefined;
}

async function findPendingPlanAsk(distributorUrl: string, sessionKey: string, doFetch: typeof fetch): Promise<AskSummary | undefined> {
  const res = await doFetch(`${distributorUrl}/sessions/${encodeURIComponent(sessionKey)}/asks?q=${encodeURIComponent('state:pending')}`).catch(() => undefined);
  if (!res?.ok) return undefined;
  const body = (await res.json().catch(() => ({}))) as { asks?: AskSummary[] };
  return (body.asks ?? []).find((a) => a.state === 'pending' && a.type === 'approval' && a.toolCall?.tool === 'propose_plan');
}

/** Resolves a pending `propose_plan` approval from a trusted GitHub `/approve`, `/revise`, `/reject`, `/implement`, or `quack:implement` label event. */
export async function resolvePendingPlanFromWebhook(
  app: GithubApp,
  opts: { distributorUrl: string; fetch?: typeof fetch; publicBaseUrl?: string },
  event: DomainEvent | undefined,
): Promise<{ session: string; choice: 'approve' | 'reject' } | undefined> {
  const action = parsePlanAction(event);
  if (!action) return undefined;
  const doFetch = opts.fetch ?? fetch;
  const session = `impl:${action.fullRepo}#${action.number}`;
  const ask = await findPendingPlanAsk(opts.distributorUrl, session, doFetch);
  if (!ask) return undefined;
  const resolution = { choice: action.choice, ...(action.reason && { reason: action.reason }) };
  const res = await doFetch(`${opts.distributorUrl}/sessions/${encodeURIComponent(session)}/asks/${encodeURIComponent(ask.id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resolution }),
  }).catch(() => undefined);
  if (!res?.ok) {
    console.warn(`github: failed to resolve plan ask ${ask.id} on ${session}: HTTP ${res?.status ?? 'unreachable'}`);
    return undefined;
  }
  const ack = action.choice === 'approve'
    ? `Plan approved by ${action.actor} — starting implementation.`
    : `Revision requested by ${action.actor} — updating plan.`;
  await postIssueComment(app, action, { body: ack, requestId: `plan-ack:${event!.id}`, sessionKey: session }, opts.publicBaseUrl)
    .catch((err) => console.warn(`github: could not post plan decision ack on ${session}: ${String(err)}`));
  return { session, choice: action.choice };
}
