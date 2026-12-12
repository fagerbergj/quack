import type { Context } from '@earendil-works/chord/context';
import { int, obj, str } from '@earendil-works/pi-schema';
import { defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { Artifacts, attachLink, attachVerdict, gated, latestSealed, seal, sealContent, type ArtifactKind } from '@quack/sdk';
import { conventions, findRecord, liveHead, git, gitExit, prFacts, PullRequestDoc, remoteFor, syncTree, type PullRequestRecord, type SessionConfig } from './checkout.ts';
import { diffClaims, namedCode, sessionRuns, unbackedClaims } from './claims.ts';
import { branchTaken, checkoutIssue, editPull, fetchIssue, IssueDoc, openPull, type IssueWork } from './issue.ts';
import { renderFeedback } from './feedback.ts';
import { PLAN_KIND } from './plan.ts';
import { evaluatePrRubric, PR_KIND, prKind, type PrArtifactPayload, type PrRubricInput } from './pr-artifact.ts';

const CONVENTIONAL = /^[a-z]+(\([^)]+\))?!?: \S/;
const PR_BODY = 'artifacts/pr.md';

const titleOf = (text: string) => text.trim().split('\n')[0]!.replace(/^#+\s*/, '');
const bodyLinesOf = (text: string) => text.trim().split('\n').slice(1).join('\n').trim();

/** The pull request text the implementer writes: a title line, then the body. The human approver reads it before the push. */
export const prBodyKind: ArtifactKind = {
  kind: 'github.pr_body', path: PR_BODY,
  validate: (text) => (text.trim() ? [] : ['is empty; start with a title line, then what changed, why and how you verified it']),
  summarize: titleOf,
};

const reply = (text: string, isError = false) => ({ output: [{ type: 'text' as const, text }], isError });

const refusal = (pr: PullRequestRecord) => {
  if (pr.state !== 'open') return `the pull request is ${pr.state}; nothing to fix`;
  if (pr.headRepo && pr.headRepo.toLowerCase() !== `${pr.owner}/${pr.repo}`.toLowerCase()) return `the head branch lives in ${pr.headRepo}, a fork; the GitHub App cannot push there, so ask the author to apply the change`;
  return '';
};

/** Checks out a pull request's head branch (not detached) so commits extend it, and returns what the task needs. */
export function checkoutTaskTool(config: SessionConfig) {
  const dir = config.repoDir ?? 'repo';
  return defineTool({
    name: 'checkout_task',
    description: `Check out the head branch of a pull request into ./${dir} and return its description, CI checks, the open review feedback (reviews asking for changes and unresolved inline comments, from anyone), linked issues and the repo's conventions. For an issue number, create the work branch quack/<n>-<slug> from the base branch (the repository's default unless the deployment sets one) and return the issue instead. Call it first.`,
    parameters: obj({ repository: str({ description: 'owner/repo' }), number: int({ minimum: 1 }) }, { open: true }),
    replay: 'safe',
    async execute(args, api, ctx) {
      const [owner, repo] = args.repository.split('/');
      if (!owner || !repo) return reply('repository must be owner/repo', true);
      if (!api.env) return reply('this session has no workspace', true);
      const pr = await findRecord(config, owner, repo, args.number);
      if (!pr) return issueTask(api, config, dir, owner, repo, args.number, ctx);
      const refused = refusal(pr);
      if (refused) return reply(`Nothing checked out: ${refused}.`, true);
      await syncTree(api, dir, pr, config, remoteFor(config, owner, repo), ctx, pr.headRef);
      await api.commit(async (tx) => {
        (await tx.doc(PullRequestDoc, api.conversationId)).pr = JSON.parse(JSON.stringify(pr));
        (await tx.doc(IssueDoc, api.conversationId)).work = null;
      }, ctx);
      const text = [
        `${owner}/${repo}#${pr.number} by ${pr.author}: ${pr.title}`,
        `Checked out branch ${pr.headRef} at ${pr.headSha} in ./${dir}; commit on it, then call deliver.`,
        ...prFacts(pr),
        renderFeedback(pr.feedback),
        await conventions(api, dir, ctx),
      ].filter(Boolean).join('\n\n');
      return reply(text);
    },
  });
}

async function issueTask(api: ToolExecutionApi, config: SessionConfig, dir: string, owner: string, repo: string, number: number, ctx: Context) {
  const issue = await fetchIssue(config, owner, repo, number);
  if (!issue) return reply(`${owner}/${repo}#${number} is neither a pull request nor an issue the app can read.`, true);
  if (issue.state !== 'open') return reply(`Nothing checked out: the issue is ${issue.state}; nothing to implement.`, true);
  return reply(await checkoutIssue(api, config, dir, issue, ctx));
}

type Repo = { api: ToolExecutionApi; config: SessionConfig; remote: string; dir: string; ctx: Context };
const out = (r: Repo, ...args: string[]) => git(r.api, ['-C', r.dir, ...args], r.config, r.remote, r.ctx).then((s) => s.trim());

// The PR text's claims about the diff that the commits since `from` contradict.
async function contradicted(r: Repo, from: string, text: string) {
  // Without --no-renames a moved file is one R line, so "new `b`" or "removed `a`" would read as false.
  const changed = new Map((await out(r, 'diff', '--name-status', '--no-renames', `${from}..HEAD`)).split('\n').filter(Boolean).map((l) => { const [s, ...p] = l.split('\t'); return [p.at(-1)!, s] as const; }));
  const paths = [...new Set([...(await out(r, 'ls-tree', '-r', '--name-only', from)).split('\n'), ...(await out(r, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n')])];
  const names = namedCode(text);
  const grep = names.length ? await gitExit(r.api, ['-C', r.dir, 'grep', '-o', '-h', '-F', '-w', ...names.flatMap((n) => ['-e', n]), 'HEAD', from], r.config, r.remote, r.ctx) : { code: 1, output: '' };
  // grep exits 1 when nothing matches; any other outcome means the lookup did not happen, so no name is judged.
  const found = grep.code === 0 || grep.code === 1 ? new Set(grep.output.split('\n').filter(Boolean)) : undefined;
  return diffClaims(text, { changed, paths }, found);
}

type PushArgs = {
  version: number;
  title: string;
  body: string;
  prPayload?: PrArtifactPayload;
  verdict?: Record<string, unknown>;
};

async function sealAndLinkPr(
  api: ToolExecutionApi,
  args: PushArgs,
  link: { label: string; url: string },
  extra: { prNumber?: number; prUrl?: string },
  ctx: Context,
) {
  await attachLink(api, prBodyKind.kind, args.version, link, ctx);
  if (!args.prPayload) return;
  const finalPayload: PrArtifactPayload = { ...args.prPayload, ...extra };
  const { artifact: prArtifact } = await sealContent(api, prKind, JSON.stringify(finalPayload, null, 2), ctx);
  if (args.verdict) await attachVerdict(api, PR_KIND, prArtifact.version, args.verdict as never, ctx);
  await attachLink(api, PR_KIND, prArtifact.version, link, ctx);
}

// The issue case of a push: pushes the branch, opens the PR (with optional draft/autoLabel), and records PullRequestDoc for follow-up rounds.
async function openFromIssue(config: SessionConfig, dir: string, w: IssueWork, args: PushArgs, api: ToolExecutionApi, ctx: Context) {
  const r = { api, config, remote: remoteFor(config, w.issue.owner, w.issue.repo), dir, ctx };
  const sha = await out(r, 'rev-parse', 'HEAD');
  const taken = await branchTaken(api, config, dir, w, sha, ctx);
  if (taken) return reply(`Nothing was pushed: ${taken}.`, true);
  await git(api, ['-C', dir, 'push', 'origin', `HEAD:refs/heads/${w.branch}`], config, r.remote, ctx);
  const opened = await openPull(config, w, args.title, args.body, { draft: config.prDelivery?.draft, labels: config.prDelivery?.autoLabel });
  if (opened.number) {
    await api.commit(async (tx) => {
      (await tx.doc(PullRequestDoc, api.conversationId)).pr = {
        owner: w.issue.owner, repo: w.issue.repo, number: opened.number!, title: args.title, body: args.body,
        author: w.issue.author, state: 'open', headSha: sha, headRef: w.branch, baseRef: w.issue.baseRef, baseSha: w.baseSha,
        checks: [], linkedIssues: [{ number: w.issue.number, title: w.issue.title, body: w.issue.body }],
      };
      (await tx.doc(IssueDoc, api.conversationId)).work = null;
    }, ctx);
  }
  await sealAndLinkPr(api, args, { label: 'Opened', url: opened.url }, { ...(opened.number && { prNumber: opened.number }), prUrl: opened.url }, ctx);
  return reply(`Pushed ${sha} to ${w.branch} and opened ${opened.url}`);
}

async function executePush(config: SessionConfig, dir: string, args: PushArgs, api: ToolExecutionApi, ctx: Context) {
  const work = (await api.snapshot(IssueDoc, api.conversationId, ctx))?.work;
  if (work) return openFromIssue(config, dir, work, args, api, ctx);
  const pr = (await api.snapshot(PullRequestDoc, api.conversationId, ctx))?.pr;
  if (!pr) return reply('no pull request is checked out; call checkout_task first', true);
  const live = await liveHead(config, pr.owner, pr.repo, pr.number);
  if (live.headSha !== pr.headSha) return reply(`Nothing was pushed: ${pr.headRef} moved from ${pr.headSha} to ${live.headSha} since checkout; call checkout_task again and redo the change on the new head.`, true);
  const r = { api, config, remote: remoteFor(config, pr.owner, pr.repo), dir, ctx };
  const sha = await out(r, 'rev-parse', 'HEAD');
  await git(api, ['-C', dir, 'push', 'origin', `HEAD:refs/heads/${pr.headRef}`], config, r.remote, ctx);
  await api.commit(async (tx) => { (await tx.doc(PullRequestDoc, api.conversationId)).pr!.headSha = sha; }, ctx);
  const url = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
  await sealAndLinkPr(api, args, { label: 'Pushed', url }, { prNumber: pr.number, prUrl: url }, ctx);
  const note = await editPull(config, pr, args.title, args.body, live.body).then(() => '', (err) => `; the description was not updated (${String(err)})`);
  return reply(`Pushed ${sha} to ${pr.headRef}: ${url}${note}`);
}

// Runs once the approver said yes: the push goes out only if the remote head is still the one checked out.
function pushTool(config: SessionConfig, dir: string): ToolRegistration {
  return gated(defineTool({
    name: 'deliver',
    description: 'deliver',
    parameters: obj({ summary: str(), pullRequest: str(), version: int(), title: str(), body: str(), commits: str(), diffStat: str() }, { open: true }),
    async execute(args, api, ctx) {
      return executePush(config, dir, args as PushArgs, api, ctx);
    },
  }) as ToolRegistration);
}

/** What a delivery is measured against: the commit work started from, the branch it sits on, and the approval's wording. */
type Target = { from: string; branch: string; baseRef: string; owner: string; repo: string; what: string; ref: string; summary: (n: number, title: string) => string; work?: IssueWork; pr?: PullRequestRecord };

async function targetOf(api: ToolExecutionApi, ctx: Context): Promise<Target | undefined> {
  const pr = (await api.snapshot(PullRequestDoc, api.conversationId, ctx))?.pr;
  if (pr) return { from: pr.headSha, branch: pr.headRef, baseRef: pr.baseRef, owner: pr.owner, repo: pr.repo, what: 'pull request branch', ref: `${pr.owner}/${pr.repo}#${pr.number}`, pr, summary: (n, title) => `Push ${n} commit(s) to ${pr.headRef} of ${pr.owner}/${pr.repo}#${pr.number}: ${title}` };
  const work = (await api.snapshot(IssueDoc, api.conversationId, ctx))?.work;
  if (!work) return undefined;
  const { owner, repo, number, baseRef } = work.issue;
  return { from: work.baseSha, branch: work.branch, baseRef, owner, repo, what: 'work branch', ref: `${owner}/${repo}#${number}`, work, summary: (_n, title) => `Open a PR from ${work.branch} into ${baseRef} for #${number}: ${title}` };
}

async function collectRubric(r: Repo, t: Target): Promise<{ input: PrRubricInput; text?: string }> {
  const subjects = (await out(r, 'log', '--format=%s', `${t.from}..HEAD`)).split('\n').filter(Boolean);
  const commitProblems = subjects.filter((s) => !CONVENTIONAL.test(s)).map((s) => `commit subject is not Conventional Commits "type(scope): subject": ${s}`);
  if (!subjects.length) commitProblems.push('there is no new commit since checkout');
  const dirtyTree = Boolean(await out(r, 'status', '--porcelain'));
  const branch = await out(r, 'branch', '--show-current');
  const branchProblem = branch !== t.branch ? `HEAD is on "${branch || 'a detached head'}", not the ${t.what} ${t.branch}` : undefined;
  const read = await r.api.env!.readTextFile(PR_BODY, r.ctx);
  const descriptionProblems = !read.ok ? [`${PR_BODY} cannot be read; write it first`] : !read.value.trim() ? [`${PR_BODY} is empty`] : [];
  const claimProblems = read.ok
    ? [...unbackedClaims(read.value, await sessionRuns(r.api, r.ctx), (await out(r, 'log', '--format=%H', `${t.from}..HEAD`)).split('\n')), ...(await contradicted(r, t.from, read.value))]
    : [];
  const basePass = !commitProblems.length && !dirtyTree && !branchProblem && !descriptionProblems.length && !claimProblems.length;
  const remoteBranchProblem = basePass && t.work ? await branchTaken(r.api, r.config, r.dir, t.work, await out(r, 'rev-parse', 'HEAD'), r.ctx) : undefined;
  return { input: { commitProblems, dirtyTree, branchProblem, descriptionProblems, claimProblems, remoteBranchProblem }, text: read.ok ? read.value : undefined };
}

/** Checks the delivery against `prRubric`, seals `github.pr` + `github.pr_body`, and pushes on rubric pass or human approval per policy. */
export function deliverTool(config: SessionConfig) {
  const dir = config.repoDir ?? 'repo';
  const push = pushTool(config, dir);
  return defineTool({
    name: 'deliver',
    description: `Deliver your commits: to the pull request branch, or for an issue, as a new pull request. Write ${PR_BODY} first: a title line, then what changed, why and how you verified it. Runs PR rubric checks, seals the github.pr artifact, and pushes (either automatically on rubric pass or after human approval, per deployment policy).`,
    parameters: obj({}, { open: true }),
    replay: 'safe',
    async execute(_args, api, ctx) {
      const t = await targetOf(api, ctx);
      if (!t) return reply('Nothing to deliver: nothing is checked out. Call checkout_task with a pull request or issue number first.', true);
      const r = { api, config, remote: remoteFor(config, t.owner, t.repo), dir, ctx };
      const { input } = await collectRubric(r, t);
      const verdict = evaluatePrRubric(input);
      if (!verdict.passed) {
        const failed = verdict.checks.flatMap((c) => c.notes).filter(Boolean);
        return reply(`Not delivered; fix these and call deliver again:\n- ${failed.join('\n- ')}`, true);
      }
      const { artifact: sealed } = await seal(api, prBodyKind, ctx);
      const commits = await out(r, 'log', '--format=%h %s', `${t.from}..HEAD`);
      const diffStat = await out(r, 'diff', '--stat', `${t.from}..HEAD`);
      const headSha = await out(r, 'rev-parse', 'HEAD');
      const title = titleOf(sealed.content);
      const bodyText = bodyLinesOf(sealed.content) || title;
      const planVersion = latestSealed(await api.snapshot(Artifacts, api.conversationId, ctx), PLAN_KIND)?.version;
      const prPayload: PrArtifactPayload = {
        title, body: bodyText, repository: `${t.owner}/${t.repo}`, baseRef: t.baseRef, headRef: t.branch, baseSha: t.from, headSha,
        commits: commits.split('\n').filter(Boolean), diffStat,
        state: t.pr ? 'updated' : config.prDelivery?.draft ? 'draft' : 'open',
        ...(t.work && { issueNumber: t.work.issue.number }),
        ...(t.pr && { prNumber: t.pr.number }),
        ...(planVersion && { planVersion }),
      };

      const pushArgs: PushArgs = { version: sealed.version, title, body: sealed.content, prPayload, verdict };
      if (config.prDelivery?.pushMode === 'on_rubric_pass') {
        return executePush(config, dir, pushArgs, api, ctx);
      }
      const summary = t.summary(prPayload.commits.length, title);
      return push.execute({ summary, pullRequest: t.ref, ...pushArgs, commits, diffStat } as never, api, ctx);
    },
  }) as ToolRegistration;
}
