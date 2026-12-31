import type { Context } from '@earendil-works/chord/context';
import { defineExtension, GenerationTask, hook, LiveDoc, ROOT_CONVERSATION_ID, type Extension, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { feedback, judged, MAX_GATE_ROUNDS, type Verdict } from '@quack/judge';
import { Artifacts, artifactsExtension, attachLink, deferTools, gate, hasPendingWork, rootOnlyExtension, sealedVersion, sealedVersions, type GateVerdict, type SealedArtifact } from '@quack/sdk';
import { dependabotAlertsTool, dismissDependabotAlertTool } from './alerts-tools.ts';
import { checkoutTool, liveHead, PullRequestDoc, type SessionConfig } from './checkout.ts';
import { IssueDoc } from './issue.ts';
import { postable } from './inline.ts';
import { parseReview, reviewInputs, reviewKind } from './review.ts';
import { reviewDeclaration, reviewerRubric } from './rubric.ts';
import { awaitingPlanApproval, PLAN_KIND, planKind, planSealGate } from './plan.ts';
import { planDeclaration, planInputs, planRubric } from './plan-rubric.ts';
import { PR_KIND, prKind } from './pr-artifact.ts';
import { prDeclaration, prInputs, prRubric } from './pr-rubric.ts';
import { checkoutRepoTool, checkoutTaskTool, deliverTool, listReposTool, prBodyKind } from './task.ts';

const EVENT: Record<string, string> = { approve: 'APPROVE', comment: 'COMMENT', request_changes: 'REQUEST_CHANGES' };

// Only an outage is worth resubmitting; a refusal would fail the same way again.
const postFailed = async (res: Response) => ({
  text: `Posting failed: ${res.status} ${(await res.text()).slice(0, 300)}. ${res.status >= 500 ? 'Call the submit tool again to retry.' : 'GitHub refused it, so a retry would fail the same way.'}`,
  isError: true,
});

const lastPosted = async (api: ToolExecutionApi, version: number | undefined, ctx: Context) => (version ? (await sealedVersion(api, reviewKind.kind, version, ctx))?.content : undefined);

const marksOf = (v: Verdict) => {
  const cap = v.cap === 'gates' ? `the gate limit was reached (${MAX_GATE_ROUNDS} versions in a row failed a code gate)` : 'the revision limit was reached';
  return `\n\n---\n**Not fully checked:** ${cap}. Checks that did not pass:\n${feedback(v.checks).map((l) => `- ${l}`).join('\n')}\n`;
};

// Posts a version once per checkout; it runs after the judge's gate, so with the judge on only a passed or released version gets here.
function post(config: SessionConfig) {
  return async (sealed: SealedArtifact, v: Verdict | null, api: ToolExecutionApi, ctx: Context) => {
    const doc = await api.snapshot(PullRequestDoc, api.conversationId, ctx);
    const pr = doc?.pr;
    if (!pr) return { text: 'Nothing was posted: no pull request is checked out; call checkout_pr first.', isError: true };
    const key = String(sealed.version);
    const reviewed = doc.reviewed?.[key];
    if (!reviewed) await api.commit(async (tx) => { const d = await tx.doc(PullRequestDoc, api.conversationId); d.reviewed = { ...d.reviewed, [key]: pr.headSha }; }, ctx);
    if (reviewed && reviewed !== pr.headSha) return { text: `Nothing was posted: v${sealed.version} reviewed ${reviewed}; review the new head and submit a new version.`, isError: true };
    // A push since checkout_pr would post a review of old code against a stale commit; the live head decides.
    const live = await liveHead(config, pr.owner, pr.repo, pr.number);
    if (live.headSha !== pr.headSha) return { text: `Nothing was posted: the pull request moved from ${pr.headSha} to ${live.headSha}; check out again with checkout_pr and review that head.`, isError: true };
    if (doc.posted?.includes(sealed.version)) return { text: `Review v${sealed.version} was already posted; nothing was sent again.` };
    if (doc.postedThisCheckout) return { text: `Review v${doc.postedThisCheckout} was already posted for this checkout; a run posts one review, so v${sealed.version} was not sent.` };
    const marks = v?.limitReached ? marksOf(v) : '';
    const event = EVENT[parseReview(sealed.content).verdict ?? ''];
    const prior = await lastPosted(api, doc.posted?.at(-1), ctx);
    const { body: text, fallbackBody, comments } = await postable(api, config.repoDir ?? 'repo', pr.baseRef, sealed.content, ctx, prior, pr.feedback?.ownThreads);
    // The request id makes a resubmit after a lost answer or a crash find the posted review instead of posting it again.
    const requestId = `${api.conversationId}/v${sealed.version}`;
    const body = { commitId: pr.headSha, event, body: text + marks, requestId, ...(comments.length ? { comments, fallbackBody: fallbackBody + marks } : {}) };
    const res = await fetch(`${config.serviceUrl}/pulls/${pr.owner}/${pr.repo}/${pr.number}/reviews`, { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${config.serviceToken}` } });
    if (!res.ok) return postFailed(res);
    const posted = (await res.json()) as { url?: string };
    await api.commit(async (tx) => { const d = await tx.doc(PullRequestDoc, api.conversationId); d.posted = [...(d.posted ?? []), sealed.version]; d.postedThisCheckout = sealed.version; }, ctx);
    if (posted.url) await attachLink(api, reviewKind.kind, sealed.version, { label: 'Posted', url: posted.url }, ctx);
    return { text: `Posted as ${event}${posted.url ? `: ${posted.url}` : ''}` };
  };
}

// A checkout that found nothing to review leaves nothing to submit; the refusal ends the run instead of inviting a revision.
async function refuseAfterSkip(api: ToolExecutionApi, ctx: Context) {
  const skipped = (await api.snapshot(PullRequestDoc, api.conversationId, ctx))?.skipped;
  return skipped && `Nothing to submit: ${skipped}. This run is over.`;
}

const REVIEW_LINK = /(?:https?:\/\/)?github\.com\/[^\s)>\]]+#pullrequestreview-\d+/gi;
const MAX_LINK_RETRIES = 2;
const canonicalLink = (u: string) => u.replace(/^(?:http:\/\/)?(?=github\.com\/)/i, 'https://');

// A review link in a reply must be one GitHub returned for this session's post; a model-written id is no proof of one.
const linkHook = () => {
  let run = '';
  let retries = 0;
  return hook(GenerationTask, {
    async onYield(answer, api, ctx) {
      if (api.conversationId !== ROOT_CONVERSATION_ID || await hasPendingWork(api, ctx)) return undefined;
      const current = String((await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.inputs[0] ?? '');
      if (current !== run) [run, retries] = [current, 0];
      const text = answer.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
      const versions = sealedVersions(await api.snapshot(Artifacts, api.conversationId, ctx), reviewKind.kind);
      const posted = [...new Set(versions.flatMap((v) => v.links?.map((l) => l.url) ?? []))];
      const made = [...new Set(text.match(REVIEW_LINK))].filter((url) => !posted.includes(canonicalLink(url)));
      if (!made.length || retries >= MAX_LINK_RETRIES) return undefined;
      retries++;
      const real = posted.length ? `The reviews it posted: ${posted.join(', ')}.` : 'It has posted no review.';
      return { kind: 'continue', continue: `Your reply links ${made.join(' and ')}, but this session posted no such review. ${real} Reply again without that link.` };
    },
  });
};

export type GithubSessionConfig = SessionConfig & { /** When true, tools are registered deferred for on-demand activation via `load_skill` or `tool_search`. */ deferred?: boolean };

let unregister: (() => void) | undefined;
let unregisterPlanPost: (() => void) | undefined;
let unregisterPlan: (() => void) | undefined;

const PLAN_FOOTER = '*Reply `/approve` (or add the `quack:implement` label) to approve and start coding, or `/revise <feedback>` to request changes.*';

// Best-effort: posts a sealed issue plan to GitHub before propose_plan pauses, so humans can review and approve directly on the issue.
function postPlanGate(config: GithubSessionConfig) {
  return async (event: { data: SealedArtifact }, p: { api?: ToolExecutionApi; ctx?: Context }): Promise<GateVerdict | undefined> => {
    if (event.data.kind !== PLAN_KIND) return undefined;
    const [api, ctx] = [p.api!, p.ctx!];
    const work = (await api.snapshot(IssueDoc, api.conversationId, ctx))?.work;
    if (!work || work.kind === 'alert' || work.kind === 'branch') return undefined;
    const sealed = await sealedVersion(api, PLAN_KIND, event.data.version, ctx);
    if (!sealed || sealed.links?.some((l) => l.label === 'Posted')) return undefined;
    const body = `**Implementation plan (v${sealed.version})**\n\n${sealed.content}\n\n---\n${PLAN_FOOTER}`;
    const payload = { body, requestId: `${api.conversationId}/plan/v${sealed.version}`, kind: 'plan', ...(process.env.QUACK_SESSION_KEY && { sessionKey: process.env.QUACK_SESSION_KEY }) };
    const { owner, repo, number } = work.issue;
    try {
      const res = await fetch(`${config.serviceUrl}/issues/${owner}/${repo}/${number}/comments`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.serviceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return (console.warn(`github: plan comment post failed (${res.status}) for ${owner}/${repo}#${number}`), undefined);
      const posted = (await res.json().catch(() => ({}))) as { url?: string };
      if (posted.url) await attachLink(api, PLAN_KIND, sealed.version, { label: 'Posted', url: posted.url }, ctx);
    } catch (err) {
      console.warn(`github: could not post plan comment for ${owner}/${repo}#${number}: ${String(err)}`);
    }
    return undefined;
  };
}

// The post gate reads the version back, so it sees the verdict the judge's gate attached before it.
function postGate(config: GithubSessionConfig) {
  const deliver = post(config);
  return async (event: { data: SealedArtifact }, p: { api?: ToolExecutionApi; ctx?: Context }): Promise<GateVerdict | undefined> => {
    if (event.data.kind !== reviewKind.kind) return undefined;
    const sealed = (await sealedVersion(p.api!, reviewKind.kind, event.data.version, p.ctx!))!;
    const out = await deliver(sealed, sealed.verdict as Verdict | null, p.api!, p.ctx!);
    return 'isError' in out && out.isError ? { kind: 'continue', feedback: out.text } : { kind: 'pass', note: out.text };
  };
}

/** The GitHub extension's session half: checkout, judged artifacts (review, plan, PR), and their delivery/approval gates. */
export function githubSessionExtensions(config: GithubSessionConfig): Extension[] {
  const defer = Boolean(config.deferred);
  judged(reviewKind.kind, { rubric: reviewerRubric, declaration: reviewDeclaration, inputs: reviewInputs(config.repoDir), refuse: refuseAfterSkip, optional: true });
  judged(PLAN_KIND, { rubric: planRubric, declaration: planDeclaration, inputs: planInputs(config.repoDir), optional: true });
  judged(PR_KIND, { rubric: prRubric, declaration: prDeclaration, inputs: prInputs(config), optional: true, draftOnly: true });
  unregister?.();
  unregister = gate('artifact.sealed', postGate(config));
  unregisterPlanPost?.();
  unregisterPlanPost = gate('artifact.sealed', postPlanGate(config));
  unregisterPlan?.();
  unregisterPlan = gate('artifact.sealed', planSealGate(), { timeoutMs: 60 * 60_000 });
  return [
    rootOnlyExtension(defineExtension({
      name: 'github',
      tools: deferTools([checkoutTool(config), checkoutTaskTool(config), listReposTool(config), checkoutRepoTool(config), deliverTool(config), dependabotAlertsTool(config), dismissDependabotAlertTool(config)], defer),
      hooks: [linkHook(), awaitingPlanApproval(planKind)],
    })),
    artifactsExtension([reviewKind, prBodyKind, prKind, planKind], { deferred: defer }),
  ];
}
