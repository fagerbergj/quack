import type { Context } from '@earendil-works/chord/context';
import { defineDoc, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { conventions, git, gitExit, PullRequestDoc, remoteFor, type SessionConfig } from './checkout.ts';
import { hydrateInEnv } from './hydrate.ts';
import { closedIssues } from './webhook.ts';

export type IssueRecord = { owner: string; repo: string; number: number; title: string; body: string; author: string | null; state: string; labels: string[]; baseRef: string };

/** The issue, alert, or standalone branch being implemented; baseSha is where commits start, as a PR's head sha is for /fix. */
export type IssueWork = { issue: IssueRecord; branch: string; baseSha: string; kind?: 'issue' | 'alert' | 'branch'; alertUrl?: string };

export const IssueDoc = defineDoc<{ work: IssueWork | null }>({
  kind: 'github.issue', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ work: null }), checkpointWhen: () => false,
});

const slugify = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '');

/** quack/<n>-<slug of the title>; the number alone when the title has no usable words. */
export function branchFor(number: number, title: string): string {
  const slug = slugify(title);
  return slug ? `quack/${number}-${slug}` : `quack/${number}`;
}

/** quack/alert-<n>-<pkg> for Dependabot alert fix branches. */
export function alertBranchFor(number: number, pkg: string): string {
  const slug = slugify(pkg);
  return slug ? `quack/alert-${number}-${slug}` : `quack/alert-${number}`;
}

/** undefined when the number is not an issue (the caller then reports the failure it already had). */
export async function fetchIssue(config: SessionConfig, owner: string, repo: string, number: number): Promise<IssueRecord | undefined> {
  const res = await fetch(`${config.serviceUrl}/issues/${owner}/${repo}/${number}`, { headers: { authorization: `Bearer ${config.serviceToken}` } });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`cannot read issue ${owner}/${repo}#${number}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json() as Promise<IssueRecord>;
}

type CheckoutOpts = { cleanWorktree?: boolean };

async function ensureWorkClone(api: ToolExecutionApi, config: SessionConfig, dir: string, remote: string, ctx: Context, opts: CheckoutOpts = {}) {
  if ((await api.env!.readTextFile(`${dir}/.git/HEAD`, ctx)).ok) {
    const current = await gitExit(api, ['-C', dir, 'remote', 'get-url', 'origin'], config, remote, ctx);
    if (current.code === 0 && current.output.trim() === remote) {
      if (opts.cleanWorktree) {
        await gitExit(api, ['-C', dir, 'reset', '--hard'], config, remote, ctx);
        await git(api, ['-C', dir, 'clean', '-fd', '-e', 'node_modules'], config, remote, ctx);
      }
      return;
    }
    const removed = await api.env!.exec(['rm', '-rf', dir], {}, ctx);
    if (!removed.ok || removed.value.exitCode !== 0) throw new Error(`could not remove existing checkout in ${dir}`);
  }
  await git(api, ['clone', '--filter=blob:none', '--no-checkout', remote, dir], config, remote, ctx);
}

async function checkoutWorkBranch(
  api: ToolExecutionApi,
  config: SessionConfig,
  dir: string,
  owner: string,
  repo: string,
  baseRef: string,
  branch: string,
  ctx: Context,
  opts: CheckoutOpts = {},
) {
  const remote = remoteFor(config, owner, repo);
  const run = (...args: string[]) => git(api, args, config, remote, ctx);
  await ensureWorkClone(api, config, dir, remote, ctx, opts);
  await run('-C', dir, 'fetch', '--filter=blob:none', 'origin', baseRef);
  await run('-C', dir, 'checkout', ...(opts.cleanWorktree ? ['-f'] : []), '-B', branch, `origin/${baseRef}`);
  await hydrateInEnv(api, dir, config.hydrateFrom ?? process.cwd(), ctx);
  return (await run('-C', dir, 'rev-parse', 'HEAD')).trim();
}

/** Clones the base branch (the repository's default unless the deployment's issueBase lists the repository) and cuts the work branch from it; returns the facts the task needs. */
export async function checkoutIssue(api: ToolExecutionApi, config: SessionConfig, dir: string, issue: IssueRecord, ctx: Context) {
  const branch = branchFor(issue.number, issue.title);
  const baseSha = await checkoutWorkBranch(api, config, dir, issue.owner, issue.repo, issue.baseRef, branch, ctx);
  await api.commit(async (tx) => { (await tx.doc(IssueDoc, api.conversationId)).work = { issue, branch, baseSha, kind: 'issue' }; }, ctx);
  return [
    `${issue.owner}/${issue.repo}#${issue.number} by ${issue.author}: ${issue.title}`,
    `Created branch ${branch} from ${issue.baseRef} at ${baseSha} in ./${dir}; commit on it, then call deliver, which opens the pull request.`,
    `Labels: ${issue.labels.join(', ') || 'none'}\nIssue:\n${issue.body || '(no description)'}`,
    await conventions(api, dir, ctx),
  ].join('\n\n');
}

/** Clones the base branch and cuts `quack/alert-<n>-<pkg>` so `deliver` can open a fix PR for a Dependabot alert without closing an issue number. */
export async function checkoutAlert(
  api: ToolExecutionApi,
  config: SessionConfig,
  dir: string,
  target: { owner: string; repo: string; number: number; pkg: string; title: string; body: string; baseRef: string; url: string },
  ctx: Context,
) {
  const branch = alertBranchFor(target.number, target.pkg);
  const baseSha = await checkoutWorkBranch(api, config, dir, target.owner, target.repo, target.baseRef, branch, ctx);
  const issue: IssueRecord = { owner: target.owner, repo: target.repo, number: target.number, title: target.title, body: target.body, author: 'dependabot[bot]', state: 'open', labels: ['security'], baseRef: target.baseRef };
  await api.commit(async (tx) => {
    (await tx.doc(PullRequestDoc, api.conversationId)).pr = null;
    (await tx.doc(IssueDoc, api.conversationId)).work = { issue, branch, baseSha, kind: 'alert', alertUrl: target.url };
  }, ctx);
  return { branch, baseSha, conventions: await conventions(api, dir, ctx) };
}

/** Clones the base branch and cuts a standalone work branch so `deliver` can open a PR without closing an issue. */
export async function checkoutBranch(
  api: ToolExecutionApi,
  config: SessionConfig,
  dir: string,
  target: { owner: string; repo: string; baseRef: string; branch: string; title: string; body: string },
  ctx: Context,
) {
  const baseSha = await checkoutWorkBranch(api, config, dir, target.owner, target.repo, target.baseRef, target.branch, ctx, { cleanWorktree: true });
  const issue: IssueRecord = {
    owner: target.owner, repo: target.repo, number: 0, title: target.title, body: target.body,
    author: null, state: 'open', labels: [], baseRef: target.baseRef,
  };
  await api.commit(async (tx) => {
    (await tx.doc(PullRequestDoc, api.conversationId)).pr = null;
    (await tx.doc(IssueDoc, api.conversationId)).work = { issue, branch: target.branch, baseSha, kind: 'branch' };
  }, ctx);
  return { branch: target.branch, baseSha, conventions: await conventions(api, dir, ctx) };
}

/** Non-empty when the branch already exists on the remote at a commit other than sha. */
export async function branchTaken(api: ToolExecutionApi, config: SessionConfig, dir: string, w: IssueWork, sha: string, ctx: Context): Promise<string> {
  const remote = remoteFor(config, w.issue.owner, w.issue.repo);
  const listed = (await git(api, ['-C', dir, 'ls-remote', 'origin', `refs/heads/${w.branch}`], config, remote, ctx)).trim().split(/\s/)[0];
  return listed && listed !== sha ? `the branch ${w.branch} already exists on ${w.issue.owner}/${w.issue.repo} with other commits; nothing was pushed` : '';
}

// pr.md's first line is the title; the rest is the body.
const bodyOf = (prMd: string) => prMd.trim().split('\n').slice(1).join('\n').trim();

/** Opens the pull request through the service, which holds the token; the body closes the issue. */
export async function openPull(
  config: SessionConfig,
  w: IssueWork,
  title: string,
  body: string,
  opts: { draft?: boolean; labels?: string[] } = {},
): Promise<{ number?: number; url: string }> {
  const rawBody = bodyOf(body);
  const text = !w.kind || w.kind === 'issue' ? `${rawBody}\n\nCloses #${w.issue.number}`.trim() : rawBody;
  const payload = {
    head: w.branch,
    base: w.issue.baseRef,
    title,
    body: text,
    ...(opts.draft && { draft: true }),
    ...(opts.labels?.length && { labels: opts.labels }),
  };
  const res = await fetch(`${config.serviceUrl}/pulls/${w.issue.owner}/${w.issue.repo}`, {
    method: 'POST', headers: { authorization: `Bearer ${config.serviceToken}` },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`cannot open the pull request: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as { number?: number; url: string };
}

/** Sets an open pull request's title and body to the pr.md the approver saw; an issue the live body closed and pr.md does not stays closed by it. */
export async function editPull(config: SessionConfig, pr: { owner: string; repo: string; number: number }, title: string, prMd: string, liveBody: string | undefined): Promise<void> {
  const text = bodyOf(prMd);
  const kept = closedIssues(liveBody).filter((n) => !closedIssues(text).includes(n)).map((n) => `Closes #${n}`);
  const res = await fetch(`${config.serviceUrl}/pulls/${pr.owner}/${pr.repo}/${pr.number}`, {
    method: 'PATCH', headers: { authorization: `Bearer ${config.serviceToken}` },
    body: JSON.stringify({ title, body: [text, ...kept].join('\n\n') }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
}
