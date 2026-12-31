import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { Artifacts, latestSealed, type DomainEvent } from '@quack/sdk';
import { appClient, jsonRes } from '@quack/sdk/testing';
import type { GithubApp } from '../src/app.ts';
import { PLAN_KIND, PLAN_PATH } from '../src/index.ts';
import { createGithubService } from '../src/service.ts';
import { answerApproval, call, cleanup, openGithubSession } from './fixtures.ts';

const extraCleanups: Array<() => void> = [];
after(async () => {
  for (const fn of extraCleanups.splice(0).reverse()) fn();
  await cleanup();
});

const SECRET = 'plan-webhook-secret';
const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
const PLAN_MD = '# Add cache TTL\n\n## Goal\nExpire stale cache entries after a configurable TTL.\n\n## Approach\nTrack insertion timestamps in `app.ts`.\n\n## Files & Changes\n- `app.ts`: store TTL timestamp per entry.\n\n## Verification\n- `node --test`\n';

function fakeGithubApp() {
  const issueComments: Array<{ id: number; node_id: string; html_url: string; body: string; user: { login: string } }> = [];
  const minimized: string[] = [];
  const app: GithubApp = {
    slug: async () => 'quack-bot',
    tokenFor: async () => 'ghs_stub',
    listInstallationRepos: async () => [],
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
        const entry = { id, node_id: `IC_node_${id}`, html_url: `https://github.com/acme/widgets/issues/12#issuecomment-${id}`, body: String((body as { body?: string })?.body ?? ''), user: { login: 'quack-bot[bot]' } };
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
  const svc = createGithubService(app, { webhookSecret: SECRET, distributorUrl: 'http://distributor', emit: () => {}, publicBaseUrl: 'https://quack.example.com/' });
  extraCleanups.push(() => svc.stop());
  const api = appClient(svc);

  const first = await api.post<{ id: number; url: string }>('/issues/acme/widgets/12/comments', { body: 'Plan v1 cc @quack-bot @alice', requestId: 'root/plan/v1', sessionKey: 'impl:acme/widgets#12', kind: 'plan' });
  assert.deepEqual([first.status, first.json.url, issueComments.length, minimized], [201, 'https://github.com/acme/widgets/issues/12#issuecomment-502', 2, []]);
  assert.match(issueComments[1]!.body, /https:\/\/quack\.example\.com\/#\/s\/impl%3Aacme%2Fwidgets%2312/);
  assert.doesNotMatch(issueComments[1]!.body, /@quack-bot/);

  assert.deepEqual([(await api.post('/issues/acme/widgets/12/comments', { body: 'Different text', requestId: 'root/plan/v1', sessionKey: 'impl:acme/widgets#12', kind: 'plan' })).status, issueComments.length], [200, 2]);
  assert.equal((await api.post('/issues/acme/widgets/12/comments', { body: 'Plan v2', requestId: 'root/plan/v2', sessionKey: 'impl:acme/widgets#12', kind: 'plan' })).status, 201);
  assert.deepEqual(minimized, ['IC_node_502']);
  assert.equal((await api.post('/issues/acme/widgets/12/comments', { body: 'hi', requestId: 'x', extra: 1 })).status, 400);
});

test('GitHub /approve, /revise, and quack:implement webhooks resolve pending propose_plan asks and ignore untrusted comments', async () => {
  const { app, issueComments } = fakeGithubApp();
  const emitted: DomainEvent[] = [];
  const gets: string[] = [];
  const patches: Array<{ url: string; body: { resolution: { choice: string; reason?: string } } }> = [];
  let pendingAsk: { id: string; type: string; state: string; toolCall: { tool: string } } | undefined;

  const svc = createGithubService(app, {
    webhookSecret: SECRET, distributorUrl: 'http://distributor', emit: (ev) => emitted.push(ev), publicBaseUrl: 'https://quack.example.com',
    fetch: (async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        gets.push(url);
        return jsonRes({ asks: url === 'http://distributor/sessions/impl%3Aacme%2Fwidgets%2312/asks?q=state%3Apending' && pendingAsk ? [pendingAsk] : [] });
      }
      patches.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
      pendingAsk = undefined;
      return jsonRes({});
    }) as unknown as typeof fetch,
  });
  extraCleanups.push(() => svc.stop());
  const api = appClient(svc);
  const sendHook = (event: string, delivery: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    return api.post('/webhook', raw, { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': sign(raw) });
  };

  const repo = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', private: false };
  const issue = { number: 12, state: 'open', title: 'Add cache TTL' };

  pendingAsk = { id: 'ask-1', type: 'approval', state: 'pending', toolCall: { tool: 'propose_plan' } };
  await sendHook('issue_comment', 'd-untrusted', { action: 'created', repository: repo, issue, comment: { author_association: 'NONE', user: { login: 'stranger' }, body: '/approve' } });
  assert.deepEqual([patches.length, emitted.length], [0, 1]);

  const rev = await sendHook('issue_comment', 'd-revise', { action: 'created', repository: repo, issue, comment: { author_association: 'OWNER', user: { login: 'jason' }, body: '/revise Add rollback notes' } });
  assert.equal(rev.status, 202);
  assert.deepEqual(rev.json, { session: 'impl:acme/widgets#12', planDecision: 'reject' });
  assert.equal(gets[0], 'http://distributor/sessions/impl%3Aacme%2Fwidgets%2312/asks?q=state%3Apending');
  assert.deepEqual(patches[0], { url: 'http://distributor/sessions/impl%3Aacme%2Fwidgets%2312/asks/ask-1', body: { resolution: { choice: 'reject', reason: 'Add rollback notes' } } });
  assert.match(issueComments.at(-1)!.body, /Revision requested by jason/);

  pendingAsk = { id: 'ask-2', type: 'approval', state: 'pending', toolCall: { tool: 'propose_plan' } };
  const appRes = await sendHook('issue_comment', 'd-approve', { action: 'created', repository: repo, issue, comment: { author_association: 'OWNER', user: { login: 'jason' }, body: '/approve' } });
  assert.deepEqual([appRes.status, appRes.json, patches[1]!.body.resolution.choice], [202, { session: 'impl:acme/widgets#12', planDecision: 'approve' }, 'approve']);
  assert.match(issueComments.at(-1)!.body, /Plan approved by jason/);

  pendingAsk = { id: 'ask-3', type: 'approval', state: 'pending', toolCall: { tool: 'propose_plan' } };
  const lblApprove = await sendHook('issues', 'd-lbl-approve', { action: 'labeled', repository: repo, issue, label: { name: 'quack:implement' }, sender: { login: 'jason' } });
  assert.deepEqual([lblApprove.status, lblApprove.json, emitted.length], [202, { session: 'impl:acme/widgets#12', planDecision: 'approve' }, 1]);

  const lblPlan = await sendHook('issues', 'd-lbl-plan', { action: 'labeled', repository: repo, issue, label: { name: 'quack:implement' }, sender: { login: 'jason' } });
  assert.deepEqual([lblPlan.status, lblPlan.json, emitted.length], [202, { emitted: 'github.issue.labeled' }, 2]);
});

test('sealing an issue plan posts the plan comment to GitHub and links it before propose_plan pauses', async () => {
  const { session, service } = await openGithubSession({
    issue: { owner: 'acme', repo: 'widgets', number: 12, title: 'Add cache TTL', body: 'Expire entries.', author: 'dev', state: 'open', labels: ['quack:plan'], baseRef: 'main' },
    responses: () => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      call('write', { path: PLAN_PATH, content: PLAN_MD }),
      call('submit_plan'),
      fauxAssistantMessage('Plan approved.'),
    ],
  });
  try {
    const run = session.submit('Draft plan for acme/widgets#12', 'plan-post-1', true);
    assert.equal((await answerApproval(session, 'approve')).tool, 'propose_plan');
    await run;
    assert.equal(service.comments.length, 1);
    assert.match(service.comments[0]!.body, /\*\*Implementation plan \(v1\)\*\*/);
    assert.match(service.comments[0]!.body, /Reply `\/approve`/);
    assert.deepEqual(latestSealed(await session.harness.snapshot(Artifacts, session.root.id, ctx), PLAN_KIND)!.links, [{ label: 'Posted', url: 'https://github.com/acme/widgets/issues/12#issuecomment-1' }]);
  } finally {
    await session.close();
  }
});
