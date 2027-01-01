import type { Context } from '@earendil-works/chord/context';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { defineDoc, defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { feedback, judgeDraft, report as judgeReport, type Verdict } from '@quack/judge';
import { Artifacts, attachLink, attachVerdict, gated, latestSealed, seal, sealContent, type ArtifactKind } from '@quack/sdk';
import type { InstalledRepo } from './app.ts';
import { conventions, findRecord, liveHead, git, prFacts, PullRequestDoc, remoteFor, syncTree, type PullRequestRecord, type SessionConfig } from './checkout.ts';
import { branchTaken, checkoutBranch, checkoutIssue, editPull, fetchIssue, IssueDoc, openPull, type IssueWork } from './issue.ts';
import { renderFeedback } from './feedback.ts';
import { PLAN_KIND } from './plan.ts';
import { PR_KIND, prKind, type PrArtifactPayload } from './pr-artifact.ts';
import { collectPrFacts, PR_BODY_PATH, prCodeVerdict, prTargetOf, resolveDiffBase, type PrDeliveryTarget } from './pr-rubric.ts';

const titleOf = (text: string) => text.trim().split('\n')[0]!.replace(/^#+\s*/, '');
const bodyLinesOf = (text: string) => text.trim().split('\n').slice(1).join('\n').trim();

const PrJudgeDoc = defineDoc<{ verdicts: Verdict[] }>({
  kind: 'github.pr_judge', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ verdicts: [] }), checkpointWhen: () => false,
});

/** The pull request text the implementer writes: a title line, then the body. The human approver reads it before the push. */
export const prBodyKind: ArtifactKind = {
  kind: 'github.pr_body', path: PR_BODY_PATH,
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

type PushArgs = { version: number; title: string; body: string; prPayload?: PrArtifactPayload; verdict?: Verdict | Record<string, unknown> };

async function sealAndLinkPr(api: ToolExecutionApi, args: PushArgs, link: { label: string; url: string }, extra: { prNumber?: number; prUrl?: string }, ctx: Context) {
  await attachLink(api, prBodyKind.kind, args.version, link, ctx);
  await api.commit(async (tx) => { (await tx.doc(PrJudgeDoc, api.conversationId)).verdicts = []; }, ctx);
  if (!args.prPayload) return;
  const finalPayload: PrArtifactPayload = { ...args.prPayload, ...extra };
  const { artifact: prArtifact } = await sealContent(api, prKind, JSON.stringify(finalPayload, null, 2), ctx);
  if (args.verdict) await attachVerdict(api, PR_KIND, prArtifact.version, args.verdict as never, ctx);
  const [owner = '', repo = ''] = finalPayload.repository.split('/');
  const meta = {
    owner, repo, fullRepo: finalPayload.repository, ...(finalPayload.prNumber !== undefined && { number: finalPayload.prNumber }),
    headSha: finalPayload.headSha, headRef: finalPayload.headRef, baseRef: finalPayload.baseRef, title: finalPayload.title, state: finalPayload.state, url: finalPayload.prUrl ?? link.url,
  };
  await attachLink(api, PR_KIND, prArtifact.version, { ...link, meta }, ctx);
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
        checks: [], linkedIssues: !w.kind || w.kind === 'issue' ? [{ number: w.issue.number, title: w.issue.title, body: w.issue.body }] : [],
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

async function buildCandidate(r: Repo, t: PrDeliveryTarget, text: string | undefined, draft: boolean): Promise<{ payload: PrArtifactPayload; commits: string; diffStat: string }> {
  const diffBase = await resolveDiffBase(r, t);
  const commits = await out(r, 'log', '--first-parent', '--format=%h %s', `${t.from}..HEAD`);
  const diffStat = await out(r, 'diff', '--stat', `${diffBase}..HEAD`);
  const headSha = await out(r, 'rev-parse', 'HEAD');
  const title = text?.trim() ? titleOf(text) : '';
  const body = text?.trim() ? (bodyLinesOf(text) || title) : '';
  const planVersion = latestSealed(await r.api.snapshot(Artifacts, r.api.conversationId, r.ctx), PLAN_KIND)?.version;
  const payload: PrArtifactPayload = {
    title, body, repository: `${t.owner}/${t.repo}`, baseRef: t.baseRef, headRef: t.branch, baseSha: diffBase, headSha,
    commits: commits.split('\n').filter(Boolean), diffStat,
    state: t.pr ? 'updated' : draft ? 'draft' : 'open',
    ...(t.work && (!t.work.kind || t.work.kind === 'issue') && { issueNumber: t.work.issue.number }),
    ...(t.pr && { prNumber: t.pr.number }),
    ...(planVersion && { planVersion }),
  };
  return { payload, commits, diffStat };
}

type JudgeStep = { verdict: Verdict } | { error: ReturnType<typeof reply> & { control?: { terminate: true } } };

async function runPrJudge(api: ToolExecutionApi, config: SessionConfig, dir: string, t: PrDeliveryTarget, payload: PrArtifactPayload, ctx: Context): Promise<JudgeStep> {
  const serialized = JSON.stringify(payload, null, 2);
  const prior = (await api.snapshot(PrJudgeDoc, api.conversationId, ctx))?.verdicts ?? [];
  const drafted = await judgeDraft(api, PR_KIND, serialized, 'deliver', ctx, { prior });
  if (drafted) {
    if ('deny' in drafted.outcome) return { error: { ...reply(drafted.outcome.deny, true), control: { terminate: true } } };
    if ('undecided' in drafted.outcome) return { error: reply(drafted.outcome.undecided, true) };
    const { verdict } = drafted.outcome;
    await api.commit(async (tx) => {
      const doc = await tx.doc(PrJudgeDoc, api.conversationId);
      doc.verdicts = [...doc.verdicts, JSON.parse(JSON.stringify(verdict)) as Verdict];
    }, ctx);
    if (!verdict.passed && !verdict.limitReached) {
      return { error: reply(`Not delivered; ${judgeReport(drafted.sealed, verdict, 'deliver', true)}`, true) };
    }
    return { verdict };
  }
  const { facts } = await collectPrFacts(api, config, dir, t, ctx);
  const verdict = prCodeVerdict(facts, serialized);
  if (!verdict.passed) {
    const failed = verdict.checks.flatMap((c) => c.notes).filter(Boolean);
    return { error: reply(`Not delivered; fix these and call deliver again:\n- ${failed.join('\n- ')}`, true) };
  }
  return { verdict };
}

/** Checks the delivery against `prRubric`, seals `github.pr` + `github.pr_body`, and pushes on rubric pass or human approval per policy. */
export function deliverTool(config: SessionConfig) {
  const dir = config.repoDir ?? 'repo';
  const push = pushTool(config, dir);
  return defineTool({
    name: 'deliver',
    description: `Deliver your commits: to the pull request branch, or for an issue, as a new pull request. Write ${PR_BODY_PATH} first: a title line, then what changed, why and how you verified it. Runs PR rubric checks, seals the github.pr artifact, and pushes (either automatically on rubric pass or after human approval, per deployment policy).`,
    parameters: obj({}, { open: true }),
    replay: 'safe',
    async execute(_args, api, ctx) {
      const t = await prTargetOf(api, ctx);
      if (!t) return reply('Nothing to deliver: nothing is checked out. Call checkout_task or checkout_repo first.', true);
      const r = { api, config, remote: remoteFor(config, t.owner, t.repo), dir, ctx };
      const read = await api.env!.readTextFile(PR_BODY_PATH, ctx);
      const { payload: prPayload, commits, diffStat } = await buildCandidate(r, t, read.ok ? read.value : undefined, Boolean(config.prDelivery?.draft));
      const judged = await runPrJudge(api, config, dir, t, prPayload, ctx);
      if ('error' in judged) return judged.error;
      const { verdict } = judged;
      // Code gates must still pass before sealing pr.md and pushing, even when a revision cap released a model-check failure for human review.
      if (verdict.gatesFailed.length) {
        const failed = verdict.checks.filter((c) => c.weight === 'gate' && Number(c.met) < 1).flatMap((c) => c.notes).filter(Boolean);
        return reply(`Not delivered; fix these and call deliver again:\n- ${failed.join('\n- ')}`, true);
      }
      const { artifact: sealed } = await seal(api, prBodyKind, ctx);
      const title = titleOf(sealed.content);
      const pushArgs: PushArgs = { version: sealed.version, title, body: sealed.content, prPayload, verdict };
      if (config.prDelivery?.pushMode === 'on_rubric_pass' && verdict.passed) {
        return executePush(config, dir, pushArgs, api, ctx);
      }
      const note = verdict.passed ? '' : ` [rubric failed at limit: ${feedback(verdict.checks).join('; ')}]`;
      const summary = `${t.summary(prPayload.commits.length, title)}${note}`;
      return push.execute({ summary, pullRequest: t.ref, ...pushArgs, commits, diffStat } as never, api, ctx);
    },
  }) as ToolRegistration;
}

const REPO_NAME_RE = /^[\w.-]+$/;
const BRANCH_NAME_RE = /^[a-zA-Z0-9._/-]+$/;

function parseRepository(repository: string): { owner: string; repo: string } | undefined {
  const parts = repository.trim().split('/');
  if (parts.length !== 2 || !REPO_NAME_RE.test(parts[0]!) || !REPO_NAME_RE.test(parts[1]!)) return undefined;
  return { owner: parts[0]!, repo: parts[1]! };
}

function validBranchName(branch: string): boolean {
  return BRANCH_NAME_RE.test(branch) && !branch.includes('..') && !branch.includes('//') && !/^[/.]|[/.]$/.test(branch);
}

type RepoInfoResponse = {
  owner: string;
  repo: string;
  fullName: string;
  defaultBranch: string;
  baseRef: string;
  language: string | null;
  archived: boolean;
  openPulls: Array<{ number: number; title: string; headRef: string; url: string }>;
};

/** Lists active (non-archived, non-fork) repositories where the GitHub App is installed. */
export function listReposTool(config: SessionConfig): ToolRegistration {
  return defineTool({
    name: 'list_repos',
    description: 'List active (non-archived, non-fork) GitHub repositories where the GitHub App is installed, sorted by most recently pushed.',
    parameters: obj({}, { open: true }),
    replay: 'safe',
    async execute() {
      const res = await fetch(`${config.serviceUrl}/repos`, { headers: { authorization: `Bearer ${config.serviceToken}` } });
      if (!res.ok) return reply(`Failed to list repositories (${res.status}): ${(await res.text()).slice(0, 300)}`, true);
      const { repos } = (await res.json()) as { repos: InstalledRepo[] };
      if (!repos.length) return reply('No active installed repositories found.');
      const lines = repos.map((r) => `- ${r.fullName} (default: ${r.defaultBranch}, language: ${r.language ?? 'unknown'}, pushed: ${r.pushedAt ?? 'never'})`);
      return reply(`Active installed repositories (${repos.length}):\n${lines.join('\n')}`);
    },
  }) as ToolRegistration;
}

/** Clones a repository's base branch onto a new standalone work branch (no issue required) and returns open PRs and repo conventions. */
export function checkoutRepoTool(config: SessionConfig): ToolRegistration {
  const dir = config.repoDir ?? 'repo';
  return defineTool({
    name: 'checkout_repo',
    description: `Check out a repository's base branch into ./${dir} on a new standalone work branch (no issue required) so you can commit changes and call deliver. Returns branch details, open pull requests, and repository conventions.`,
    parameters: obj({
      repository: str({ description: 'owner/repo' }),
      branch: str({ description: 'Work branch name (e.g. quack/test-audit-2026-05-03); cannot match the default or base branch' }),
      title: opt(str({ description: 'Optional short task title for delivery context' })),
      body: opt(str({ description: 'Optional task description for delivery context' })),
    }, { open: true }),
    replay: 'safe',
    async execute(args, api, ctx) {
      const target = parseRepository(args.repository);
      if (!target) return reply('repository must be owner/repo', true);
      const branch = args.branch.trim();
      if (!validBranchName(branch)) return reply(`invalid branch name "${args.branch}"`, true);
      if (!api.env) return reply('this session has no workspace', true);
      const res = await fetch(`${config.serviceUrl}/repos/${target.owner}/${target.repo}`, { headers: { authorization: `Bearer ${config.serviceToken}` } });
      if (!res.ok) return reply(`Failed to read repository ${target.owner}/${target.repo} (${res.status}): ${(await res.text()).slice(0, 300)}`, true);
      const info = (await res.json()) as RepoInfoResponse;
      if (info.archived) return reply(`Nothing checked out: ${target.owner}/${target.repo} is archived.`, true);
      if (branch === info.baseRef || branch === info.defaultBranch) {
        return reply(`Nothing checked out: branch "${branch}" must not match base/default branch (${info.baseRef}).`, true);
      }
      const checked = await checkoutBranch(api, config, dir, {
        owner: target.owner, repo: target.repo, baseRef: info.baseRef, branch,
        title: args.title?.trim() || branch, body: args.body?.trim() || '',
      }, ctx);
      const openPulls = info.openPulls.length
        ? `Open pull requests (${info.openPulls.length}):\n${info.openPulls.map((p) => `- #${p.number}: ${p.title} (${p.headRef}) ${p.url}`).join('\n')}`
        : 'Open pull requests: none';
      return reply([
        `${info.fullName} (default: ${info.defaultBranch}, base: ${info.baseRef})`,
        `Created branch ${checked.branch} from ${info.baseRef} at ${checked.baseSha} in ./${dir}; commit on it, then call deliver to open a pull request.`,
        openPulls,
        checked.conventions,
      ].filter(Boolean).join('\n\n'));
    },
  }) as ToolRegistration;
}
