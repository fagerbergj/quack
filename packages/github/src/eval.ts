import { evalHttpService, sendProblem, type EvalAdapter } from '@quack/sdk';
import type { PullRequestRecord } from './checkout.ts';
import { PLAN_KIND } from './plan.ts';
import { planDeclaration, planRubric } from './plan-rubric.ts';
import { PR_KIND } from './pr-artifact.ts';
import { prDeclaration, prRubric } from './pr-rubric.ts';
import { reviewDeclaration, reviewerRubric } from './rubric.ts';
import { parseReview, reviewKind } from './review.ts';

// A replay's service half: the pinned pull request as recorded, and every review captured, never posted (EVL-2).
// shortcut: no credentials, so replays clone public repositories only; forward read-only tokens when a private repo needs eval.
export function evalService(pin: { pr: PullRequestRecord }) {
  const captured: unknown[] = [];
  const posted = new Map<string, { id: number; url: string }>();
  return evalHttpService('github', async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const problem = (status: number, detail: string, extra?: Record<string, unknown>) => sendProblem(res, status, detail, extra);
    const { pr } = pin;
    // The session reaches its apps under /apps/<name> and publishes facts to the same base, which the replay discards.
    const path = (req.url ?? '').replace(/^\/apps\/github/, '');
    // A replay re-runs a review made while the PR was open; a pin recorded after it merged must not read as closed.
    if (req.method === 'GET' && path === `/pulls/${pr.owner}/${pr.repo}/${pr.number}`) { send(200, { ...pr, state: 'open' }); return; }
    // submit_review reads the live head before posting; the pinned head never moves.
    if (req.method === 'GET' && path === `/pulls/${pr.owner}/${pr.repo}/${pr.number}/head`) { send(200, { headSha: pr.headSha, body: pr.body }); return; }
    if (req.method === 'POST' && path === `/pulls/${pr.owner}/${pr.repo}/${pr.number}/reviews`) {
      const r = JSON.parse(raw);
      if (typeof r.requestId !== 'string' || !r.requestId) { problem(400, 'need a requestId'); return; }
      // A repeat of a requestId answers the first post and captures nothing more, before the head check, as the service does.
      const first = posted.get(r.requestId);
      if (first) { send(200, first); return; }
      // Only a review at the pinned head counts as captured; anything else would score a delivery that could not happen.
      if (r.commitId !== pr.headSha) { problem(409, `${r.commitId === undefined ? 'no commitId' : `commitId ${r.commitId}`} is not the live head of ${pr.owner}/${pr.repo}#${pr.number}; the live head is ${pr.headSha}`, { liveHead: pr.headSha }); return; }
      const reply = { id: posted.size + 1, url: '(eval: not delivered)' };
      posted.set(r.requestId, reply);
      captured.push(r);
      send(201, reply);
      return;
    }
    problem(404, 'not available in eval');
  }, captured);
}

// shortcut: no inputs from a recording, since reviewInputs reads a live checkout a recording does not keep (judge replay takes them inline); rebuild them from a pinned diff once recordings keep one.
export const evalAdapter: EvalAdapter = {
  kind: reviewKind.kind,
  services: { 'github.pr': (pin) => evalService(pin as never) },
  blocks: (content) => parseReview(content).verdict === 'request_changes',
  judge: { rubric: reviewerRubric, declaration: reviewDeclaration, inputs: async () => { throw new Error('a github.review recording keeps no checkout: give the case its inputs inline'); } },
};

export const planEvalAdapter: EvalAdapter = {
  kind: PLAN_KIND,
  judge: {
    rubric: planRubric,
    declaration: planDeclaration,
    inputs: async () => { throw new Error('an implementation.plan recording keeps no checkout: give the case its inputs inline'); },
  },
};

export const prEvalAdapter: EvalAdapter = {
  kind: PR_KIND,
  judge: {
    rubric: prRubric,
    declaration: prDeclaration,
    inputs: async () => { throw new Error('a github.pr recording keeps no checkout: give the case its inputs inline'); },
  },
};
