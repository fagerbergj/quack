import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { Artifacts, latestSealed, serveApp, type DomainEvent } from '@quack/sdk';
import { openSession } from '@quack/session';
import type { GithubApp } from '../src/app.ts';
import { githubSessionExtensions, PLAN_KIND, PLAN_PATH } from '../src/index.ts';
import { createGithubService } from '../src/service.ts';
import { answerApproval, cleanup, fakeService, remotes, tmp } from './fixtures.ts';

const extraCleanups: Array<() => void> = [];
after(async () => {
  for (const fn of extraCleanups.reverse()) fn();
  await cleanup();
});

const SECRET = 'plan-webhook-secret';
const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

const PLAN_MD = `# Add cache TTL

## Goal
Expire stale cache entries after a configurable TTL.

## Approach
Track insertion timestamps in \`app.ts\`.

## Files & Changes
- \`app.ts\`: store TTL timestamp per entry.

## Verification
- \`node --test\`
`;

function fakeGithubApp() {
  const issueComments: Array<{ id: number; node_id: string; html_url: string; body: string; user: { login: string } }> = [];
  const minimized: string[] = [];
  const app: GithubApp = {
    slug: async () => 'quack-bot',
    tokenFor: async () => 'ghs_stub',
    credentialFor: async () => ({ token: 'ghs_stub', expiresAt: '2099-01-01T00:00:00Z' }),
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    asInstallation: async (_owner, _repo, method, path, body) => {
      if (method === 'POST' && path === '/graphql') {
        const id = (body as { variables?: { id?: string } })?.variables?.id;
        if (id) minimized.push(id);
        return { status: 200, json: { data: { minimizeComment: { minimizedComment: { isMinimized: true } } } }, link: '' };
      }
      if (method === 'GET' && path.includes('/comments')) return { status: 200, json: issueComments, link: '' };
      if (method === 'POST' && path.endsWith('/comments')) {
        const id = 500 + issueComments.length + 1;
        const entry = {
          id,
          node_id: `IC_node_${id}`,
          html_url: `https://github.com/acme/widgets/issues/12#issuecomment-${id}`,
          body: String((body as { body?: string })?.body ?? ''),
          user: { login: 'quack-bot[bot]' },
        };
        issueComments.push(entry);
        return { status: 201, json: entry, link: '' };
      }
      return { status: 200, json: {}, link: '' };
    },
  };
  return { app, issueComments, minimized };
}

test('POST /issues/:owner/:repo/:number/comments posts idempotently, strips mentions, appends Studio link, and minimizes earlier plan comments', async () => {
  const { app, issueComments, minimized } = fakeGithubApp();
  issueComments.push({ id: 100, node_id: 'IC_human', html_url: 'https://github.com/acme/widgets/issues/12#issuecomment-100', body: '<!-- quack-plan --> human note', user: { login: 'jason' } });
  const svc = createGithubService(app, {
    webhookSecret: SECRET,
    distributorUrl: 'http://distributor',
    label: 'quack:review',
    agent: 'quack',
    webhookRouting: 'events',
    emit: () => {},
    publicBaseUrl: 'https://quack.example.com/',
  });
  extraCleanups.push(() => { void svc.stop(); });
  const srv = serveApp(svc).listen(0, '127.0.0.1');
  await new Promise<void>((r) => { srv.once('listening', () => r()); });
  extraCleanups.push(() => srv.close());
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  const post = (payload: unknown) => fetch(`${base}/issues/acme/widgets/12/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const first = await post({ body: 'Plan v1 cc @quack-bot @alice', requestId: 'root/plan/v1', sessionKey: 'impl:acme/widgets#12', kind: 'plan' });
  assert.equal(first.status, 201);
  const firstJson = (await first.json()) as { id: number; url: string };
  assert.equal(firstJson.url, 'https://github.com/acme/widgets/issues/12#issuecomment-502');
  assert.equal(issueComments.length, 2);
  assert.match(issueComments[1]!.body, /https:\/\/quack\.example\.com\/#\/s\/impl%3Aacme%2Fwidgets%2312/);
  assert.doesNotMatch(issueComments[1]!.body, /@quack-bot/);
  assert.deepEqual(minimized, [], 'first bot plan does not minimize human comments');

  // Repeat requestId returns 200 and does not double-post.
  const repeat = await post({ body: 'Different text', requestId: 'root/plan/v1', sessionKey: 'impl:acme/widgets#12', kind: 'plan' });
  assert.equal(repeat.status, 200);
  assert.equal(issueComments.length, 2);

  // Posting a newer plan (v2) minimizes the earlier bot plan comment (v1) as OUTDATED, leaving non-plan/human comments alone.
  const second = await post({ body: 'Plan v2', requestId: 'root/plan/v2', sessionKey: 'impl:acme/widgets#12', kind: 'plan' });
  assert.equal(second.status, 201);
  assert.deepEqual(minimized, ['IC_node_502']);

  // Open/invalid payload returns 400.
  const bad = await post({ body: 'hi', requestId: 'x', extra: 1 });
  assert.equal(bad.status, 400);
});

test('GitHub /approve, /revise, and quack:implement webhooks resolve pending propose_plan asks and ignore untrusted comments', async () => {
  const { app, issueComments } = fakeGithubApp();
  const emitted: DomainEvent[] = [];
  const gets: string[] = [];
  const patches: Array<{ url: string; body: { resolution: { choice: string; reason?: string } } }> = [];
  let pendingAsk: { id: string; type: string; state: string; toolCall: { tool: string } } | undefined;

  const distFetch = (async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') {
      gets.push(url);
      const isTarget = url === 'http://distributor/sessions/impl%3Aacme%2Fwidgets%2312/asks?q=state%3Apending';
      return new Response(JSON.stringify({ asks: isTarget && pendingAsk ? [pendingAsk] : [] }), { status: 200 });
    }
    patches.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
    pendingAsk = undefined;
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;

  const svc = createGithubService(app, {
    webhookSecret: SECRET,
    distributorUrl: 'http://distributor',
    fetch: distFetch,
    label: 'quack:review',
    agent: 'quack',
    webhookRouting: 'events',
    emit: (ev) => emitted.push(ev),
    publicBaseUrl: 'https://quack.example.com',
  });
  extraCleanups.push(() => { void svc.stop(); });
  const srv = serveApp(svc).listen(0, '127.0.0.1');
  await new Promise<void>((r) => { srv.once('listening', () => r()); });
  extraCleanups.push(() => srv.close());
  const webhookUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/webhook`;

  const sendHook = async (event: string, delivery: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': sign(raw) },
      body: raw,
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  const repo = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', private: false };
  const issue = { number: 12, state: 'open', title: 'Add cache TTL' };

  // 1. Untrusted /approve does NOT resolve pending ask.
  pendingAsk = { id: 'ask-1', type: 'approval', state: 'pending', toolCall: { tool: 'propose_plan' } };
  await sendHook('issue_comment', 'd-untrusted', { action: 'created', repository: repo, issue, comment: { author_association: 'NONE', user: { login: 'stranger' }, body: '/approve' } });
  assert.equal(patches.length, 0);
  assert.equal(emitted.length, 1);

  // 2. Trusted /revise rejects pending ask with feedback and posts ack comment.
  const rev = await sendHook('issue_comment', 'd-revise', { action: 'created', repository: repo, issue, comment: { author_association: 'OWNER', user: { login: 'jason' }, body: '/revise Add rollback notes' } });
  assert.equal(rev.status, 202);
  assert.deepEqual(rev.json, { session: 'impl:acme/widgets#12', planDecision: 'reject' });
  assert.equal(patches.length, 1);
  assert.equal(gets[0], 'http://distributor/sessions/impl%3Aacme%2Fwidgets%2312/asks?q=state%3Apending');
  assert.deepEqual(patches[0], {
    url: 'http://distributor/sessions/impl%3Aacme%2Fwidgets%2312/asks/ask-1',
    body: { resolution: { choice: 'reject', reason: 'Add rollback notes' } },
  });
  assert.match(issueComments.at(-1)!.body, /Revision requested by jason/);

  // 3. Trusted /approve approves pending ask without emitting a duplicate command event.
  pendingAsk = { id: 'ask-2', type: 'approval', state: 'pending', toolCall: { tool: 'propose_plan' } };
  const appRes = await sendHook('issue_comment', 'd-approve', { action: 'created', repository: repo, issue, comment: { author_association: 'OWNER', user: { login: 'jason' }, body: '/approve' } });
  assert.equal(appRes.status, 202);
  assert.deepEqual(appRes.json, { session: 'impl:acme/widgets#12', planDecision: 'approve' });
  assert.equal(patches[1]!.body.resolution.choice, 'approve');
  assert.match(issueComments.at(-1)!.body, /Plan approved by jason/);

  // 4. Adding `quack:implement` when a plan is pending approves it instead of re-emitting to sdlc/issue-plan.
  pendingAsk = { id: 'ask-3', type: 'approval', state: 'pending', toolCall: { tool: 'propose_plan' } };
  const lblApprove = await sendHook('issues', 'd-lbl-approve', { action: 'labeled', repository: repo, issue, label: { name: 'quack:implement' }, sender: { login: 'jason' } });
  assert.equal(lblApprove.status, 202);
  assert.deepEqual(lblApprove.json, { session: 'impl:acme/widgets#12', planDecision: 'approve' });
  assert.equal(emitted.length, 1, 'label-as-approve did not re-emit github.issue.labeled');

  // 5. Adding `quack:implement` when NO plan is pending emits `github.issue.labeled` normally.
  const lblPlan = await sendHook('issues', 'd-lbl-plan', { action: 'labeled', repository: repo, issue, label: { name: 'quack:implement' }, sender: { login: 'jason' } });
  assert.equal(lblPlan.status, 202);
  assert.deepEqual(lblPlan.json, { emitted: 'github.issue.labeled' });
  assert.equal(emitted.length, 2);
});

test('sealing an issue plan posts the plan comment to GitHub and links it before propose_plan pauses', async () => {
  const { base, head } = await remotes();
  const issue = { owner: 'acme', repo: 'widgets', number: 12, title: 'Add cache TTL', body: 'Expire entries.', author: 'dev', state: 'open', labels: ['quack:plan'], baseRef: 'main' };
  const service = await fakeService(head, {}, issue);
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_task', { repository: 'acme/widgets', number: 12 }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('write', { path: PLAN_PATH, content: PLAN_MD }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('submit_plan', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Plan approved.'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [CodingTools, ...githubSessionExtensions({ serviceUrl: service.url, serviceToken: 'svc', gitBaseUrl: base })],
    },
  });
  try {
    const run = session.submit('Draft plan for acme/widgets#12', 'plan-post-1', true);
    const pending = await answerApproval(session, 'approve');
    assert.equal(pending.tool, 'propose_plan');
    await run;
    assert.equal(service.comments.length, 1);
    assert.match(service.comments[0]!.body, /\*\*Implementation plan \(v1\)\*\*/);
    assert.match(service.comments[0]!.body, /Reply `\/approve`/);
    const doc = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    const sealed = latestSealed(doc, PLAN_KIND)!;
    assert.deepEqual(sealed.links, [{ label: 'Posted', url: 'https://github.com/acme/widgets/issues/12#issuecomment-1' }]);
  } finally {
    await session.close();
  }
});
