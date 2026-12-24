import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { appStream } from '@quack/distributor';
import { createGithubService, type GithubApp } from '@quack/github';
import { createAutomationsService } from '@quack/automations';
import { serveApp } from '@quack/sdk';

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups.reverse()) fn(); });

const SECRET = 'sdlc-e2e-secret';
const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

const stubGithubApp: GithubApp = {
  slug: async () => 'quack-jason',
  tokenFor: async () => 'ghs_stub',
  credentialFor: async () => ({ token: 'ghs_stub', expiresAt: new Date(Date.now() + 3600_000).toISOString() }),
  asApp: async () => ({ status: 200, json: {}, link: '' }),
  asInstallation: async () => ({ status: 200, json: {}, link: '' }),
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

test('end-to-end event-driven SDLC loop: issue -> plan -> approve -> PR link -> review -> fix cap -> re-review -> approve', async () => {
  const existingSessions = new Set<string>();
  const submissions: Array<{ url: string; key: string; agent: string; trust: string | null; input: string }> = [];

  const fetchStub = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const m = /^\/sessions\/([^/]+)(\/invocations)?$/.exec(u.pathname);
    const key = m ? decodeURIComponent(m[1]!) : '';
    if (!init?.method || init.method === 'GET') {
      const ok = existingSessions.has(key);
      return { ok, status: ok ? 200 : 404, json: async () => (ok ? { key, state: 'idle' } : {}) };
    }
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { input: string };
    existingSessions.add(key);
    submissions.push({ url, key, agent: u.searchParams.get('agent') ?? '', trust: u.searchParams.get('trust'), input: body.input });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const stream = appStream(async () => new Set(['github', 'automations']));
  const schedules = createAutomationsService({
    distributorUrl: 'http://distributor',
    dbPath: ':memory:',
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: fetchStub,
    subscribe: stream.subscriber('automations', ['*']),
    jobs: {
      'sdlc/issue-plan': {
        agent: 'quack',
        on: { event: 'github.issue.labeled', match: { label: 'quack:implement' } },
        sessionKey: 'impl:{{fullRepo}}#{{number}}',
        title: 'Implement {{fullRepo}}#{{number}}: {{title}}',
        input: 'Load implementation-plan skill and generate implementation.plan for {{fullRepo}}#{{number}}.',
      },
      'sdlc/plan-to-pr': {
        agent: 'quack',
        on: { event: 'artifact.approved', match: { kind: 'implementation.plan' }, when: { sessionExists: true } },
        sessionKey: '{{session}}',
        input: 'Plan v{{version}} approved. Implement the approved plan and call deliver to open the PR.',
      },
      'sdlc/pr-review': {
        agent: 'quack',
        on: { event: 'github.pr.labeled', match: { label: 'quack:review', state: 'open' } },
        sessionKey: 'github:{{fullRepo}}#{{number}}',
        title: 'Review {{fullRepo}}#{{number}}: {{title}}',
        input: 'Load pr-review skill and review PR {{fullRepo}}#{{number}} at {{headSha}}.',
      },
      'sdlc/review-to-fix': {
        agent: 'quack',
        on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' }, when: { maxRounds: 2, roundKey: 'pr:{{fullRepo}}#{{number}}' } },
        sessionKey: '{{linkedSession}}',
        input: 'Review requested changes on {{fullRepo}}#{{number}}; evaluate findings, fix valid ones, and deliver.',
      },
      'sdlc/push-rereview': {
        agent: 'quack',
        on: { event: 'github.pr.synchronize', match: { labels: 'quack:review', state: 'open' }, when: { sessionExists: true } },
        sessionKey: 'github:{{fullRepo}}#{{number}}',
        input: 'New commits pushed to {{fullRepo}}#{{number}} ({{headSha}}); re-review.',
      },
      'sdlc/pr-fix': {
        agent: 'quack',
        on: { event: 'github.issue_comment', match: { command: '/fix', isPr: true, trusted: true, state: 'open' } },
        sessionKey: 'impl:{{fullRepo}}#{{number}}',
        input: 'Load implementer skill and fix {{fullRepo}}#{{number}}: {{instruction}}',
      },
    },
  });
  cleanups.push(() => { void schedules.stop(); });

  const gh = createGithubService(stubGithubApp, {
    webhookSecret: SECRET,
    distributorUrl: 'http://distributor',
    emit: (ev) => stream.emit(ev),
    fetch: fetchStub,
  });
  cleanups.push(() => { gh.stop(); });
  const srv = serveApp(gh).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  cleanups.push(() => { srv.close(); });
  const webhookUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/webhook`;

  const sendHook = async (event: string, delivery: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': sign(raw) },
      body: raw,
    });
    await flushMicrotasks();
    return res.status;
  };

  const repo = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', private: false };

  // 1. Public issue labeled `quack:implement` -> opens quack session in public environment; redelivering the same delivery ID is idempotent.
  const issueHook = { action: 'labeled', repository: repo, label: { name: 'quack:implement' }, sender: { login: 'jason' }, issue: { number: 10, state: 'open', title: 'Add TTL', body: 'Expire keys' } };
  assert.equal(await sendHook('issues', 'd-1', issueHook), 202);
  assert.equal(await sendHook('issues', 'd-1', issueHook), 202);
  assert.equal(submissions.length, 1);
  assert.deepEqual({ key: submissions[0]!.key, agent: submissions[0]!.agent, trust: submissions[0]!.trust }, { key: 'impl:acme/widgets#10', agent: 'quack', trust: 'public' });

  // 2. Human approves `implementation.plan` v1 -> fires `sdlc/plan-to-pr` on the same session.
  await stream.publish('impl:acme/widgets#10', [{ seq: 2, id: 'artifact:approved:a1', at: 2, type: 'artifact.approved', data: { kind: 'implementation.plan', version: 1, approvalId: 'a1' } }]);
  await flushMicrotasks();
  assert.equal(submissions.length, 2);
  assert.equal(submissions[1]!.key, 'impl:acme/widgets#10');
  assert.match(submissions[1]!.input, /Plan v1 approved/);

  // 3. Implementer delivers `github.pr` #42 -> automations auto-links `pr:acme/widgets#42 -> impl:acme/widgets#10`.
  await stream.publish('impl:acme/widgets#10', [{ seq: 3, id: 'artifact:github.pr:1:delivered', at: 3, type: 'artifact.delivered', data: { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/widgets/pull/42' } }]);
  await flushMicrotasks();

  // 4. PR #42 labeled `quack:review` -> opens separate public-trust `quack` review session `github:acme/widgets#42`.
  assert.equal(await sendHook('pull_request', 'd-2', { action: 'labeled', repository: repo, label: { name: 'quack:review' }, pull_request: { number: 42, state: 'open', title: 'feat: TTL', labels: [{ name: 'quack:review' }], head: { sha: 'sha1', ref: 'quack/10-add-ttl' }, base: { ref: 'main' } } }), 202);
  assert.equal(submissions.length, 3);
  assert.deepEqual({ key: submissions[2]!.key, agent: submissions[2]!.agent, trust: submissions[2]!.trust }, { key: 'github:acme/widgets#42', agent: 'quack', trust: 'public' });

  // 5. Bot posts self-review with `**Verdict: request changes.**` -> routes via {{linkedSession}} back to implementer (round 1).
  assert.equal(await sendHook('pull_request_review', 'd-3', { action: 'submitted', repository: repo, pull_request: { number: 42, title: 'feat: TTL', head: { sha: 'sha1' } }, review: { id: 101, state: 'commented', body: '**Verdict: request changes.** Fix leak.' } }), 202);
  assert.equal(submissions.length, 4);
  assert.equal(submissions[3]!.key, 'impl:acme/widgets#10');
  assert.equal(submissions[3]!.trust, 'public');

  // 6. Implementer pushes new commit -> `pull_request.synchronize` with `quack:review` label re-reviews existing session; unlabeled or unseen PR does nothing.
  assert.equal(await sendHook('pull_request', 'd-4', { action: 'synchronize', repository: repo, pull_request: { number: 42, state: 'open', title: 'feat: TTL', labels: [{ name: 'quack:review' }], head: { sha: 'sha2', ref: 'quack/10-add-ttl' }, base: { ref: 'main' } } }), 202);
  assert.equal(submissions.length, 5);
  assert.equal(submissions[4]!.key, 'github:acme/widgets#42');
  assert.match(submissions[4]!.input, /sha2/);

  assert.equal(await sendHook('pull_request', 'd-4a', { action: 'synchronize', repository: repo, pull_request: { number: 42, state: 'open', title: 'feat: TTL', labels: [], head: { sha: 'sha2b', ref: 'quack/10-add-ttl' }, base: { ref: 'main' } } }), 202);
  assert.equal(submissions.length, 5, 'synchronize without quack:review label skips re-review');

  assert.equal(await sendHook('pull_request', 'd-4b', { action: 'synchronize', repository: repo, pull_request: { number: 99, state: 'open', title: 'Unreviewed', labels: [{ name: 'quack:review' }], head: { sha: 'shaX', ref: 'x' }, base: { ref: 'main' } } }), 202);
  assert.equal(submissions.length, 5, 'sessionExists=true skips PR #99 with no reviewer session');

  // 7. Second changes_requested fires round 2; third hits maxRounds=2 cap and stops!
  assert.equal(await sendHook('pull_request_review', 'd-5', { action: 'submitted', repository: repo, pull_request: { number: 42, title: 'feat: TTL', head: { sha: 'sha2' } }, review: { id: 102, state: 'changes_requested', body: 'One more fix.' } }), 202);
  assert.equal(submissions.length, 6);
  assert.equal(await sendHook('pull_request_review', 'd-6', { action: 'submitted', repository: repo, pull_request: { number: 42, title: 'feat: TTL', head: { sha: 'sha3' } }, review: { id: 103, state: 'changes_requested', body: 'Third round.' } }), 202);
  assert.equal(submissions.length, 6, 'round 3 capped by maxRounds=2');

  // 8. Final approve does NOT trigger review-to-fix.
  assert.equal(await sendHook('pull_request_review', 'd-7', { action: 'submitted', repository: repo, pull_request: { number: 42, title: 'feat: TTL', head: { sha: 'sha3' } }, review: { id: 104, state: 'approved', body: 'LGTM' } }), 202);
  assert.equal(submissions.length, 6);

  // 9. Private repository webhook invokes `quack` with trust='private'.
  const privRepo = { owner: { login: 'acme' }, name: 'internal', full_name: 'acme/internal', private: true };
  assert.equal(await sendHook('issues', 'd-8', { action: 'labeled', repository: privRepo, label: { name: 'quack:implement' }, issue: { number: 3, state: 'open', title: 'Secret feature' } }), 202);
  assert.equal(submissions.length, 7);
  assert.deepEqual({ agent: submissions[6]!.agent, trust: submissions[6]!.trust }, { agent: 'quack', trust: 'private' });

  // 10. Trusted `/fix` comment on an open PR routes to `quack` in private environment.
  assert.equal(await sendHook('issue_comment', 'd-9', { action: 'created', repository: privRepo, issue: { number: 5, state: 'open', title: 'Fix me', pull_request: {} }, comment: { author_association: 'OWNER', user: { login: 'jason' }, body: '/fix tighten types' } }), 202);
  assert.equal(submissions.length, 8);
  assert.deepEqual({ key: submissions[7]!.key, agent: submissions[7]!.agent, trust: submissions[7]!.trust }, { key: 'impl:acme/internal#5', agent: 'quack', trust: 'private' });
  assert.match(submissions[7]!.input, /tighten types/);

  // 11. Private PR labeled `quack:review` and subsequent `synchronize` both carry trust='private' on `quack`.
  assert.equal(await sendHook('pull_request', 'd-10', { action: 'labeled', repository: privRepo, label: { name: 'quack:review' }, pull_request: { number: 5, state: 'open', title: 'Private PR', labels: [{ name: 'quack:review' }], head: { sha: 'p1', ref: 'feat' }, base: { ref: 'main' } } }), 202);
  assert.equal(await sendHook('pull_request', 'd-11', { action: 'synchronize', repository: privRepo, pull_request: { number: 5, state: 'open', title: 'Private PR', labels: [{ name: 'quack:review' }], head: { sha: 'p2', ref: 'feat' }, base: { ref: 'main' } } }), 202);
  assert.equal(submissions.length, 10);
  assert.deepEqual({ key: submissions[8]!.key, agent: submissions[8]!.agent, trust: submissions[8]!.trust }, { key: 'github:acme/internal#5', agent: 'quack', trust: 'private' });
  assert.deepEqual({ key: submissions[9]!.key, agent: submissions[9]!.agent, trust: submissions[9]!.trust }, { key: 'github:acme/internal#5', agent: 'quack', trust: 'private' });
});

test('artifact-driven PR delivery triggers review with propagated trust and CI failure routes to linked session', async () => {
  const existingSessions = new Set<string>();
  const submissions: Array<{ key: string; agent: string; trust: string | null; input: string }> = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const m = /^\/sessions\/([^/]+)(\/invocations)?$/.exec(u.pathname);
    const key = m ? decodeURIComponent(m[1]!) : '';
    if (!init?.method || init.method === 'GET') return { ok: existingSessions.has(key), status: existingSessions.has(key) ? 200 : 404, json: async () => ({}) };
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { input: string };
    existingSessions.add(key);
    submissions.push({ key, agent: u.searchParams.get('agent') ?? '', trust: u.searchParams.get('trust'), input: body.input });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const stream = appStream(async () => new Set(['github', 'automations']), async (key) => (key.includes('acme/widgets') ? 'public' : 'private'));
  const schedules = createAutomationsService({
    distributorUrl: 'http://distributor',
    dbPath: ':memory:',
    fetch: fetchStub,
    subscribe: stream.subscriber('automations', ['*']),
    jobs: {
      'sdlc/pr-delivered-review': {
        agent: 'quack',
        on: { event: 'artifact.delivered', match: { kind: 'github.pr' } },
        sessionKey: 'github:{{meta.fullRepo}}#{{meta.number}}',
        title: 'Review {{meta.fullRepo}}#{{meta.number}}: {{meta.title}}',
        input: 'Review {{meta.fullRepo}}#{{meta.number}} at {{meta.headSha}} ({{where}})',
      },
      'sdlc/ci-to-fix': {
        agent: 'quack',
        on: { event: 'github.pr.checks_completed', match: { conclusion: 'failure' }, when: { maxRounds: 2, roundKey: 'ci:{{fullRepo}}#{{number}}' } },
        sessionKey: '{{linkedSession}}',
        input: 'CI failed on {{fullRepo}}#{{number}} ({{headSha}})',
      },
    },
  });
  cleanups.push(() => { void schedules.stop(); });

  await stream.publish('impl:acme/widgets#10', [{
    seq: 1, id: 'artifact:github.pr:1:delivered:https://github.com/acme/widgets/pull/42', at: 1, type: 'artifact.delivered',
    data: {
      kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/widgets/pull/42',
      meta: { owner: 'acme', repo: 'widgets', fullRepo: 'acme/widgets', number: 42, headSha: 'sha1', headRef: 'quack/10', baseRef: 'main', title: 'feat: TTL', state: 'open', url: 'https://github.com/acme/widgets/pull/42' },
    },
  }]);
  await flushMicrotasks();
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0], { key: 'github:acme/widgets#42', agent: 'quack', trust: 'public', input: 'Review acme/widgets#42 at sha1 (Opened)' });

  // CI failure on PR #42 routes back to the linked implementer session `impl:acme/widgets#10`.
  stream.emit({
    id: 'github:ci-1', type: 'github.pr.checks_completed', trust: 'public',
    data: { fullRepo: 'acme/widgets', number: 42, headSha: 'sha1', conclusion: 'failure' },
  });
  await flushMicrotasks();
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[1], { key: 'impl:acme/widgets#10', agent: 'quack', trust: 'public', input: 'CI failed on acme/widgets#42 (sha1)' });
});

test('Dependabot PR CI automation routes green to review without label and red to implementer without overlapping ci-to-fix', async () => {
  const submissions: Array<{ key: string; agent: string; trust: string | null; input: string }> = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const m = /^\/sessions\/([^/]+)(\/invocations)?$/.exec(u.pathname);
    const key = m ? decodeURIComponent(m[1]!) : '';
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { input: string };
    submissions.push({ key, agent: u.searchParams.get('agent') ?? '', trust: u.searchParams.get('trust'), input: body.input });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const prs: Record<number, Record<string, unknown>> = {
    50: { number: 50, state: 'open', draft: false, title: 'build(deps): bump vitest', user: { login: 'dependabot[bot]' }, base: { ref: 'main' }, labels: [], html_url: 'https://github.com/acme/widgets/pull/50' },
    51: { number: 51, state: 'open', draft: false, title: 'build(deps): bump typescript', user: { login: 'dependabot[bot]' }, base: { ref: 'main' }, labels: [], html_url: 'https://github.com/acme/widgets/pull/51' },
    52: { number: 52, state: 'closed', draft: false, title: 'build(deps): old bump', user: { login: 'dependabot[bot]' }, base: { ref: 'main' }, labels: [], html_url: 'https://github.com/acme/widgets/pull/52' },
    42: { number: 42, state: 'open', draft: false, title: 'feat: TTL', user: { login: 'jason' }, base: { ref: 'main' }, labels: [], html_url: 'https://github.com/acme/widgets/pull/42' },
  };
  const ghApp: GithubApp = {
    ...stubGithubApp,
    asInstallation: async (_o, _r, _m, path) => {
      const m = /\/pulls\/(\d+)$/.exec(path);
      return { status: 200, json: (m ? prs[Number(m[1])] : {}) ?? {}, link: '' };
    },
  };

  const stream = appStream(async () => new Set(['github', 'automations']));
  const schedules = createAutomationsService({
    distributorUrl: 'http://distributor',
    dbPath: ':memory:',
    fetch: fetchStub,
    subscribe: stream.subscriber('automations', ['*']),
    jobs: {
      'sdlc/dependabot-review': {
        agent: 'quack',
        on: { event: 'github.pr.checks_completed', match: { author: 'dependabot[bot]', state: 'open', conclusion: 'success', appSlug: 'github-actions' } },
        whenBusy: 'queue',
        sessionKey: 'github:{{fullRepo}}#{{number}}',
        dedupeKey: 'dependabot-review:{{fullRepo}}#{{number}}:{{headSha}}',
        title: 'Review {{fullRepo}}#{{number}}: {{title}}',
        input: 'Review Dependabot PR {{fullRepo}}#{{number}} ({{title}}) at {{headSha}}',
      },
      'sdlc/dependabot-ci-fix': {
        agent: 'quack',
        on: { event: 'github.pr.checks_completed', match: { author: 'dependabot[bot]', state: 'open', conclusion: 'failure', appSlug: 'github-actions' }, when: { maxRounds: 3, roundKey: 'dep-ci:{{fullRepo}}#{{number}}' } },
        whenBusy: 'queue',
        sessionKey: 'impl:{{fullRepo}}#{{number}}',
        dedupeKey: 'dependabot-fix:{{fullRepo}}#{{number}}:{{headSha}}',
        title: 'Fix CI {{fullRepo}}#{{number}}: {{title}}',
        input: 'Fix Dependabot CI failure on {{fullRepo}}#{{number}} at {{headSha}}',
      },
      'sdlc/ci-to-fix': {
        agent: 'quack',
        on: { event: 'github.pr.checks_completed', match: { conclusion: 'failure' }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3, roundKey: 'ci:{{fullRepo}}#{{number}}' } },
        whenBusy: 'queue',
        sessionKey: '{{linkedSession}}',
        input: 'Fix linked CI failure on {{fullRepo}}#{{number}} at {{headSha}}',
      },
    },
  });
  cleanups.push(() => { void schedules.stop(); });

  const gh = createGithubService(ghApp, {
    webhookSecret: SECRET,
    distributorUrl: 'http://distributor',
    emit: (ev) => stream.emit(ev),
    fetch: fetchStub,
  });
  cleanups.push(() => { gh.stop(); });
  const srv = serveApp(gh).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  cleanups.push(() => { srv.close(); });
  const webhookUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/webhook`;
  const repo = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', private: false };

  const sendSuite = async (delivery: string, prNumber: number, conclusion: string, headSha: string, appSlug = 'github-actions') => {
    const raw = JSON.stringify({
      action: 'completed',
      repository: repo,
      check_suite: { id: prNumber, status: 'completed', conclusion, head_sha: headSha, head_branch: 'dependabot/npm/x', app: { slug: appSlug }, pull_requests: [{ id: prNumber, number: prNumber }] },
    });
    const res = await fetch(webhookUrl, { method: 'POST', headers: { 'x-github-event': 'check_suite', 'x-github-delivery': delivery, 'x-hub-signature-256': sign(raw) }, body: raw });
    await flushMicrotasks();
    return res.status;
  };

  // Green GitHub Actions check suite on open Dependabot PR routes directly to reviewer without any label.
  assert.equal(await sendSuite('dep-1', 50, 'success', 'sha-50a'), 202);
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0], { key: 'github:acme/widgets#50', agent: 'quack', trust: 'public', input: 'Review Dependabot PR acme/widgets#50 (build(deps): bump vitest) at sha-50a' });

  // Duplicate check suite on the same headSha is deduped, and non-github-actions or closed PR suites are ignored.
  assert.equal(await sendSuite('dep-1b', 50, 'success', 'sha-50a'), 202);
  assert.equal(await sendSuite('dep-2', 50, 'success', 'sha-50b', 'codecov'), 202);
  assert.equal(await sendSuite('dep-3', 52, 'success', 'sha-52'), 202);
  assert.equal(submissions.length, 1);

  // Red GitHub Actions check suite on Dependabot PR routes to implementer; even after pr:51 is linked, ci-to-fix does not double-fire.
  assert.equal(await sendSuite('dep-4', 51, 'failure', 'sha-51a'), 202);
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[1], { key: 'impl:acme/widgets#51', agent: 'quack', trust: 'public', input: 'Fix Dependabot CI failure on acme/widgets#51 at sha-51a' });

  await stream.publish('impl:acme/widgets#51', [{ seq: 1, id: 'artifact:github.pr:1:delivered', at: 1, type: 'artifact.delivered', data: { kind: 'github.pr', version: 1, where: 'Pushed', link: 'https://github.com/acme/widgets/pull/51' } }]);
  await flushMicrotasks();
  assert.equal(await sendSuite('dep-5', 51, 'failure', 'sha-51b'), 202);
  assert.equal(submissions.length, 3, 'second failure on linked Dependabot PR fires only dependabot-ci-fix, not ci-to-fix');
  assert.equal(submissions[2]!.key, 'impl:acme/widgets#51');

  // Non-Dependabot linked PR still routes via ci-to-fix.
  await stream.publish('impl:acme/widgets#10', [{ seq: 2, id: 'artifact:github.pr:2:delivered', at: 2, type: 'artifact.delivered', data: { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/widgets/pull/42' } }]);
  await flushMicrotasks();
  assert.equal(await sendSuite('dep-6', 42, 'failure', 'sha-42'), 202);
  assert.equal(submissions.length, 4);
  assert.deepEqual(submissions[3], { key: 'impl:acme/widgets#10', agent: 'quack', trust: 'public', input: 'Fix linked CI failure on acme/widgets#42 at sha-42' });
});

type AutoMergeFixture = {
  sha: string;
  prs: Record<number, Record<string, unknown>>;
  checkRuns: Array<{ name: string; status: string; conclusion: string | null }>;
  mergedCalls: Array<{ path: string; body: unknown }>;
  postReview: (delivery: string, prNumber: number, prAuthor: string) => Promise<number>;
  postChecks: (delivery: string, prNumber: number, conclusion: string) => Promise<number>;
};

async function startAutoMergeHarness(sha: string): Promise<AutoMergeFixture> {
  const mergedCalls: Array<{ path: string; body: unknown }> = [];
  const prs: Record<number, Record<string, unknown>> = {
    50: { number: 50, state: 'open', draft: false, user: { login: 'dependabot[bot]' }, head: { sha, ref: 'dependabot/npm/zod', repo: { full_name: 'acme/widgets' } }, base: { ref: 'main', repo: { full_name: 'acme/widgets' } } },
    55: { number: 55, state: 'open', draft: false, user: { login: 'jason' }, head: { sha, ref: 'feat/human', repo: { full_name: 'acme/widgets' } }, base: { ref: 'main', repo: { full_name: 'acme/widgets' } } },
  };
  const checkRuns: Array<{ name: string; status: string; conclusion: string | null }> = [{ name: 'check', status: 'completed', conclusion: 'success' }];
  const ghApp: GithubApp = {
    ...stubGithubApp,
    slug: async () => 'quack-jason',
    asInstallation: async (_o, _r, method, path, body) => {
      if (method === 'GET' && /\/pulls\/(\d+)$/.test(path)) return { status: 200, json: prs[Number(/\/pulls\/(\d+)$/.exec(path)![1])], link: '' };
      if (method === 'GET' && /\/reviews/.test(path)) return { status: 200, json: [{ id: 1, user: { login: 'quack-jason[bot]' }, state: 'APPROVED', commit_id: sha }], link: '' };
      if (method === 'GET' && /\/check-runs/.test(path)) return { status: 200, json: { check_runs: checkRuns }, link: '' };
      if (method === 'GET' && path.endsWith('/status')) return { status: 200, json: { state: 'pending', statuses: [] }, link: '' };
      if (method === 'PUT' && path.endsWith('/merge')) {
        mergedCalls.push({ path, body });
        const num = Number(/\/pulls\/(\d+)\/merge$/.exec(path)?.[1]);
        if (prs[num]) prs[num].state = 'closed';
        return { status: 200, json: { merged: true, sha }, link: '' };
      }
      return { status: 204, json: undefined, link: '' };
    },
  };

  const stream = appStream(async () => new Set(['github', 'automations']));
  const gh = createGithubService(ghApp, {
    webhookSecret: SECRET,
    distributorUrl: 'http://distributor',
    emit: (ev) => stream.emit(ev),
    autoMerge: { authors: ['dependabot[bot]'], methods: ['squash'], deleteBranch: true },
  });
  cleanups.push(() => { gh.stop(); });
  const mergeParams = { owner: '{{owner}}', repo: '{{repo}}', number: '{{number}}', headSha: '{{headSha}}', method: 'squash' };
  const schedules = createAutomationsService({
    distributorUrl: 'http://distributor',
    dbPath: ':memory:',
    subscribe: stream.subscriber('automations', ['*']),
    invokeAction: async (action, params, ctx) => gh.invokeAction!(action.slice('github.'.length), params, ctx),
    jobs: {
      'sdlc/dependabot-auto-merge': {
        action: 'github.merge_pull_request',
        params: mergeParams,
        on: { event: 'github.pr.review_submitted', match: { state: 'approved', prAuthor: 'dependabot[bot]', prState: 'open', draft: false } },
      },
      'sdlc/dependabot-auto-merge-on-checks': {
        action: 'github.merge_pull_request',
        params: mergeParams,
        on: { event: 'github.pr.checks_completed', match: { author: 'dependabot[bot]', state: 'open', draft: false, conclusion: ['success', 'neutral', 'skipped'] } },
      },
    },
  });
  cleanups.push(() => { void schedules.stop(); });

  const srv = serveApp(gh).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  cleanups.push(() => { srv.close(); });
  const webhookUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/webhook`;
  const repo = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', private: false };

  const sendHook = async (event: string, delivery: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    const res = await fetch(webhookUrl, { method: 'POST', headers: { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': sign(raw) }, body: raw });
    await flushMicrotasks();
    return res.status;
  };
  return {
    sha, prs, checkRuns, mergedCalls,
    postReview: (delivery, prNumber, prAuthor) => sendHook('pull_request_review', delivery, {
      action: 'submitted', repository: repo,
      pull_request: { number: prNumber, state: 'open', draft: false, title: 'PR', user: { login: prAuthor }, head: { sha, ref: 'b' }, base: { ref: 'main' }, labels: [] },
      review: { id: prNumber, state: 'approved', commit_id: sha, user: { login: 'quack-jason[bot]' }, body: 'Approve.' },
    }),
    postChecks: (delivery, prNumber, conclusion) => sendHook('check_suite', delivery, {
      action: 'completed', repository: repo,
      check_suite: { id: 900, head_sha: sha, head_branch: 'dependabot/npm/zod', status: 'completed', conclusion, app: { slug: 'github-actions' }, pull_requests: [{ number: prNumber }] },
    }),
  };
}

test('approved Dependabot PR review invokes guarded github.merge_pull_request deterministically with zero LLM sessions', async () => {
  const h = await startAutoMergeHarness('e'.repeat(40));

  // Human PR approval never triggers merge.
  assert.equal(await h.postReview('am-human', 55, 'jason'), 202);
  assert.equal(h.mergedCalls.length, 0);

  // Dependabot PR approval deterministically squash-merges on exact headSha.
  assert.equal(await h.postReview('am-dep', 50, 'dependabot[bot]'), 202);
  assert.equal(h.mergedCalls.length, 1);
  assert.deepEqual(h.mergedCalls[0], { path: '/repos/acme/widgets/pulls/50/merge', body: { sha: h.sha, merge_method: 'squash' } });
});

test('Dependabot PR approved while CI is still running merges once all check suites finish green', async () => {
  const h = await startAutoMergeHarness('f'.repeat(40));
  h.checkRuns.splice(0, h.checkRuns.length,
    { name: 'build-and-test', status: 'in_progress', conclusion: null },
    { name: 'instrumentation-tests', status: 'in_progress', conclusion: null },
  );

  // Approval arrives while CI is in_progress → merge_pull_request refuses (409) without merging.
  assert.equal(await h.postReview('am-early-rev', 50, 'dependabot[bot]'), 202);
  assert.equal(h.mergedCalls.length, 0);

  // First check suite finishes while second is still running → still refuses (409) and does not burn dedupeKey.
  h.checkRuns[0] = { name: 'build-and-test', status: 'completed', conclusion: 'success' };
  assert.equal(await h.postChecks('am-suite-1', 50, 'success'), 202);
  assert.equal(h.mergedCalls.length, 0);

  // Final check suite finishes green → merges cleanly on exact headSha; subsequent checks are no-ops.
  h.checkRuns[1] = { name: 'instrumentation-tests', status: 'completed', conclusion: 'success' };
  assert.equal(await h.postChecks('am-suite-2', 50, 'success'), 202);
  assert.equal(h.mergedCalls.length, 1);
  assert.deepEqual(h.mergedCalls[0], { path: '/repos/acme/widgets/pulls/50/merge', body: { sha: h.sha, merge_method: 'squash' } });

  assert.equal(await h.postChecks('am-suite-3', 50, 'neutral'), 202);
  assert.equal(h.mergedCalls.length, 1);
});
