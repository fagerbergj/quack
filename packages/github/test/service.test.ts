import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, STATUS_CODES, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { serveApp, type DomainEvent } from '@quack/sdk';
import { assertPromoted, createGithubService, githubApp, ownerRepo } from '../src/index.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function listen(server: Server) {
  servers.push(server.listen(0));
  await new Promise((r) => server.once('listening', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type CallBody = { repositories?: string[]; comments?: Array<{ path: string }>; event?: string; body?: string; commit_id?: string; draft?: boolean; query?: string; variables?: unknown; labels?: string[] };
// A fake GitHub API that verifies the app JWT the way GitHub does: RS256 over header.body, issuer = app id.
const calls: Array<{ method: string; path: string; auth: string; version?: string; body?: CallBody }> = [];
const review = (id: number, login: string, state: string, body = '', commit_id = 'abc1230000000000000000000000000000000000', node_id?: string) => ({ id, user: { login }, state, body, commit_id, ...(node_id ? { node_id } : {}), submitted_at: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString() });
// Out of order on purpose: pat's approval is listed before the request it supersedes. 100 older filler reviews push the rest onto page 2.
const reviews = [
  ...Array.from({ length: 100 }, (_, i) => review(i - 200, `filler${i}`, 'COMMENTED')),
  review(3, 'pat', 'APPROVED'),
  review(1, 'maria', 'CHANGES_REQUESTED', 'Handle the empty list.', 'old000'),
  review(2, 'pat', 'CHANGES_REQUESTED', 'Rename this.'),
  review(4, 'lee', 'COMMENTED', 'Nit: spacing.'),
  review(5, 'sam', 'COMMENTED'),
  review(6, 'quack-app[bot]', 'DISMISSED', 'stale'),
];
let graphqlErrors = false;
let scopedLifeMs = 3600_000;
let reviewCommentsDown = false;
const posted15: Array<{ id: number; user: { login: string }; state: string; body?: string; commit_id?: string; html_url: string }> = [];
const thread = (isResolved: boolean, path: string, body: string, login = 'maria', databaseId?: number) => ({ isResolved, path, line: 4, originalLine: 4, comments: { nodes: [{ ...(databaseId !== undefined ? { databaseId } : {}), body, author: { login } }] } });
const threads = [thread(false, 'app.ts', 'Off by one.'), thread(true, 'old.ts', 'Fixed already.')];
// Newest first, as the service asks: page 1 is full of others' comments and the reply, page 2 holds the app's comment it answers.
const reviewComments = [
  { id: 900, in_reply_to_id: 800, user: { login: 'dev' }, path: 'app.ts', line: 4, original_commit_id: 'abc1230000000000000000000000000000000000', created_at: '2026-11-09T23:01:00Z', body: 'Checked on prod.' },
  ...Array.from({ length: 99 }, (_, i) => ({ id: 500 + i, user: { login: 'maria' }, path: 'app.ts', line: 1, created_at: '2026-11-09T23:00:00Z', body: 'noise' })),
  { id: 800, user: { login: 'quack-app[bot]' }, path: 'app.ts', line: 4, original_commit_id: 'old999', created_at: '2026-11-09T22:58:00Z', body: 'question: exposed?' },
];
function jwtValid(auth: string) {
  const [head, body, sig] = auth.replace(/^Bearer /, '').split('.');
  const ok = createVerify('RSA-SHA256').update(`${head}.${body}`).verify(publicKey, Buffer.from(sig, 'base64url'));
  return ok && JSON.parse(Buffer.from(body, 'base64url').toString()).iss === '123';
}
const github = await listen(
  createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const c of req) raw += c;
      const auth = String(req.headers.authorization);
      calls.push({ method: req.method!, path: req.url!, auth, version: req.headers['x-github-api-version'] as string | undefined, body: raw ? JSON.parse(raw) : undefined });
      const reply = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      // GitHub's API is case-insensitive: a mixed-case owner reaches the same repository.
      const url = req.url!.replace(/^\/repos\/ACME\//, '/repos/acme/');
      if (url === '/app') return jwtValid(auth) ? reply(200, { slug: 'quack-app' }) : reply(401, {});
      if (url === '/repos/acme/widgets/installation') return jwtValid(auth) ? reply(200, { id: 42 }) : reply(401, {});
      if (url === '/repos/acme/other/installation') return jwtValid(auth) ? reply(200, { id: 42 }) : reply(401, {});
      if (url === '/repos/acme/private/installation') return reply(404, { message: 'Not Found' });
      // A request that names repositories is a session's credential, minted as `ghs_scoped_<repo>`; the service's own token has no body.
      if (url === '/app/installations/42/access_tokens') {
        const scope = calls.at(-1)!.body?.repositories?.[0];
        return jwtValid(auth) ? reply(201, { token: scope ? `ghs_scoped_${scope}` : 'ghs_test', expires_at: new Date(Date.now() + (scope ? scopedLifeMs : 3600_000)).toISOString() }) : reply(401, {});
      }
      if (url === '/repos/acme/widgets/pulls/7' && req.method === 'PATCH') return reply(200, { number: 7, html_url: 'https://github.com/acme/widgets/pull/7' });
      if (url === '/repos/acme/widgets/pulls/404' && req.method === 'PATCH') return reply(404, { message: 'Not Found' });
      if (url === '/repos/acme/widgets/pulls/7' && auth === 'token ghs_test') return reply(200, { state: 'open', merged: false,number: 7, title: 't', body: 'Fixes #3', user: { login: 'dev' }, head: { sha: 'abc1230000000000000000000000000000000000', ref: 'fix' }, base: { ref: 'main' } });
      const mirrored = { html_url: `https://github.com/acme/widgets/pull/${url.split('/').at(-1)}`, title: 'Fix the cache', base: { repo: { full_name: 'acme/widgets' } } };
      if (url === '/repos/acme/widgets/pulls/9') return reply(200, { ...mirrored, number: 9, state: 'closed', merged: true, merged_at: '2026-11-01T00:00:00Z', closed_at: '2026-11-01T00:00:00Z' });
      if (url === '/repos/acme/widgets/pulls/10') return reply(200, { ...mirrored, number: 10, state: 'closed', merged: false, merged_at: null, closed_at: '2026-11-02T00:00:00Z' });
      if (url === '/repos/acme/widgets/pulls/11') return reply(200, { ...mirrored, number: 11, state: 'open', merged: false, merged_at: null, closed_at: null, updated_at: '2026-11-03T00:00:00Z' });
      if (url === '/repos/acme/widgets/pulls/19') return reply(500, { message: 'Server Error' });
      if (url === '/repos/acme/widgets/pulls/24') return res.writeHead(429, { 'retry-after': '3600' }).end('{"message":"rate limited"}');
      if (url === '/repos/acme/widgets/pulls/25') return reply(503, { message: 'unavailable' });
      if (url === '/repos/acme/widgets/pulls/26') return res.writeHead(429, { 'retry-after': '3600' }).end('{"message":"rate limited"}');
      if (url === '/repos/acme/widgets/pulls/8' && auth === 'token ghs_test') return reply(200, { number: 8, title: 't', body: '', user: { login: 'dev' }, head: { sha: 'full111', ref: 'big' }, base: { ref: 'main', repo: { private: true } } });
      // Every page full: a commit whose check runs never end.
      if (url?.startsWith('/repos/acme/widgets/commits/full111/check-runs')) return reply(200, { check_runs: Array.from({ length: 100 }, (_, i) => ({ name: `c${i}`, status: 'completed', conclusion: 'success' })) });
      if (url === '/repos/acme/widgets/issues/12' && auth === 'token ghs_test') return reply(200, { number: 12, title: 'Add TTL', body: 'b', state: 'open', user: { login: 'dev' }, labels: [{ name: 'bug' }] });
      if (url === '/repos/acme/widgets/issues/9') return reply(200, { number: 9, pull_request: {} });
      if (url === '/repos/acme/widgets' && auth === 'token ghs_test') return reply(200, { default_branch: 'trunk' });
      if (url === '/repos/acme/widgets/pulls' && req.method === 'POST') return reply(201, { number: 13, html_url: 'https://github.com/acme/widgets/pull/13' });
      if (url === '/repos/acme/widgets/pulls/7/files?per_page=100') return reply(200, [{ filename: 'src/a.ts', additions: 5, deletions: 2 }]);
      if (url === '/repos/acme/widgets/issues/3') return reply(200, { number: 3, title: 'bug', body: 'b' });
      const page = /^\/repos\/acme\/widgets\/commits\/abc1230000000000000000000000000000000000\/check-runs\?per_page=100&page=(\d+)$/.exec(url);
      // 150 check runs: the only failing one is on the second page.
      if (page) return reply(200, { check_runs: Array.from({ length: page[1] === '1' ? 100 : 50 }, (_, i) => ({ name: `c${page[1]}-${i}`, status: 'completed', conclusion: page[1] === '2' && i === 49 ? 'failure' : 'success' })) });
      // GitHub refuses a whole review when one inline line is off the diff.
      if (url === '/repos/acme/widgets/pulls/7/reviews' && calls.at(-1)!.body?.comments?.some((c) => c.path === 'gone.ts')) return reply(422, { message: 'Line could not be resolved' });
      if (url === '/repos/acme/widgets/pulls/7/reviews' && calls.at(-1)!.body?.comments?.some((c) => c.path === 'down.ts')) return reply(503, { message: 'unavailable' });
      if (url === '/repos/acme/widgets/pulls/7/reviews') return auth === 'token ghs_test' ? reply(200, { id: 9, html_url: 'https://github.com/acme/widgets/pull/7#review-9' }) : reply(401, {});
      if (url === '/repos/acme/widgets/pulls/14') return reply(200, { number: 14, user: { login: 'Quack-App[bot]' }, head: { sha: 'abc1230000000000000000000000000000000000' } });
      if (url === '/repos/acme/widgets/pulls/14/reviews') return calls.at(-1)!.body?.event === 'COMMENT' ? reply(200, { id: 10, html_url: 'https://github.com/acme/widgets/pull/14#review-10' }) : reply(422, { message: 'Can not approve your own pull request' });
      const reviewPage = /^\/repos\/acme\/widgets\/pulls\/7\/reviews\?per_page=100&page=(\d+)$/.exec(url);
      if (reviewPage) return reply(200, reviews.slice((Number(reviewPage[1]) - 1) * 100, Number(reviewPage[1]) * 100));
      const commentPage = /^\/repos\/acme\/widgets\/pulls\/7\/comments\?sort=created&direction=desc&per_page=100&page=(\d+)$/.exec(url);
      if (commentPage && reviewCommentsDown) return reply(503, { message: 'unavailable' });
      if (commentPage && auth === 'token ghs_test') return reply(200, reviewComments.slice((Number(commentPage[1]) - 1) * 100, Number(commentPage[1]) * 100));
      if (url === '/repos/acme/widgets/pulls/15' && req.method === 'GET') return reply(200, { number: 15, user: { login: 'dev' }, head: { sha: 'abc1230000000000000000000000000000000000' } });
      if (url === '/repos/acme/widgets/pulls/15/reviews' && req.method === 'POST') {
        const id = 100 + posted15.length;
        posted15.push({ id, user: { login: 'quack-app[bot]' }, state: 'COMMENTED', body: calls.at(-1)!.body?.body, commit_id: calls.at(-1)!.body?.commit_id, html_url: `https://github.com/acme/widgets/pull/15#review-${id}` });
        return reply(200, posted15.at(-1));
      }
      const page15 = /^\/repos\/acme\/widgets\/pulls\/15\/reviews\?per_page=100&page=(\d+)$/.exec(url);
      if (page15) return reply(200, [...reviews.slice(0, 100), ...posted15].slice((Number(page15[1]) - 1) * 100, Number(page15[1]) * 100));
      if (url === '/repos/acme/widgets/pulls/16' && auth === 'token ghs_test') return reply(200, { number: 16, title: 't', body: 'Fixes #17, closes #3', user: { login: 'dev' }, head: { sha: 'abc1230000000000000000000000000000000000', ref: 'fix' }, base: { ref: 'main' } });
      if (url === '/repos/acme/widgets/pulls/18/reviews') return reply(422, { message: 'Unprocessable' });
      if (url === '/repos/acme/widgets/pulls/28') return reply(200, { number: 28, user: { login: 'dev' }, head: { sha: 'abc1230000000000000000000000000000000000' } });
      if (url === '/repos/acme/widgets/pulls/28/reviews') return reply(409, { message: 'Conflict' });
      if (url === '/repos/acme/widgets/issues/17') return reply(410, { message: 'This issue was deleted' });
      if (url === '/graphql' && graphqlErrors) return reply(200, { errors: [{ message: 'Resource not accessible by integration' }] });
      if (url === '/graphql') return reply(200, { data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } });
      reply(404, {});
    })();
  }),
);

const distributor = await listen(
  createServer((req, res) => {
    if (req.url === '/agents') return res.writeHead(200).end(JSON.stringify({ agents: [{ name: 'reviewer', version: 1, status: 'promoted' }, { name: 'researcher', version: 1, status: 'draft' }] }));
    res.writeHead(404).end();
  }),
);

const emitted: DomainEvent[] = [];
const config = { webhookSecret: 'hook-secret', distributorUrl: distributor, emit: (ev: DomainEvent) => emitted.push(ev) };
const service = await listen(serveApp(createGithubService(githubApp({ appId: '123', privateKey, apiUrl: github }), config)));

function deliver(event: string, payload: unknown, opts: { secret?: string; id?: string; to?: string } = {}) {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac('sha256', opts.secret ?? 'hook-secret').update(body).digest('hex')}`;
  return fetch(`${opts.to ?? service}/webhook`, { method: 'POST', body, headers: { 'x-github-event': event, 'x-hub-signature-256': sig, 'x-github-delivery': opts.id ?? 'd-1' } }).then((r) => r.status);
}

const repository = { name: 'widgets', full_name: 'acme/widgets', owner: { login: 'acme' } };
const pr = { number: 7, title: 'Fix the cache', body: 'Closes #3', head: { sha: 'abc1230000000000000000000000000000000000', ref: 'fix' }, base: { ref: 'main' } };

test('verified webhooks emit typed domain events and reject bad signatures', async () => {
  emitted.length = 0;
  assert.equal(await deliver('pull_request', { action: 'labeled', label: { name: 'quack:review' }, pull_request: pr, repository }, { secret: 'wrong' }), 401);
  assert.equal(await deliver('ping', { repository }, { id: 'd-ping' }), 200);
  assert.equal(await deliver('pull_request', { action: 'labeled', label: { name: 'quack:review' }, pull_request: pr, repository }, { id: 'd-7' }), 202);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.id, 'github:d-7');
  assert.equal(emitted[0]!.type, 'github.pr.labeled');
  assert.equal(emitted[0]!.data.label, 'quack:review');
});

test('the issue route returns an issue with the default branch; a pull request number is not an issue', async () => {
  const get = (n: number, token = 'svc-secret') => fetch(`${service}/issues/acme/widgets/${n}`, { headers: { authorization: `Bearer ${token}` } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.deepEqual((await get(12)).body, { owner: 'acme', repo: 'widgets', number: 12, title: 'Add TTL', body: 'b', author: 'dev', state: 'open', labels: ['bug'], baseRef: 'trunk' });
  assert.equal((await get(9)).status, 404);
  const onV1 = await listen(serveApp(createGithubService(githubApp({ appId: '123', privateKey, apiUrl: github }), { ...config, issueBase: { 'acme/widgets': 'v1', 'acme/other': 'next' } })));
  const issue = await fetch(`${onV1}/issues/acme/widgets/12`).then((r) => r.json());
  assert.equal(issue.baseRef, 'v1', 'the listed repository uses its issueBase');
  const casedOnly = await listen(serveApp(createGithubService(githubApp({ appId: '123', privateKey, apiUrl: github }), { ...config, issueBase: { 'Acme/Widgets': 'v1' } })));
  assert.equal((await fetch(`${casedOnly}/issues/acme/widgets/12`).then((r) => r.json())).baseRef, 'v1', 'the lookup ignores case, as prKey does');
  const elsewhere = await listen(serveApp(createGithubService(githubApp({ appId: '123', privateKey, apiUrl: github }), { ...config, issueBase: { 'acme/other': 'next' } })));
  assert.equal((await fetch(`${elsewhere}/issues/acme/widgets/12`).then((r) => r.json())).baseRef, 'trunk', 'an unlisted repository keeps its default branch');
});

// POST /pulls/{owner}/{repo}/{number}/reviews; the target leaves the body, and each post gets its own requestId unless it names one.
let requests = 0;
const mark = () => `\n\n<!-- quack-delivery: rq-${requests} -->`;
const reviewAt = (target: string, body: unknown) => fetch(`${service}/pulls/${target}/reviews`, { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer svc-secret' } });
const postTo = ({ target = 'acme/widgets/7', ...body }: Record<string, unknown>) =>
  reviewAt(target as string, { requestId: `rq-${++requests}`, ...body }).then(async (r) => ({ status: r.status, body: await r.json() }));
const problemShape = (b: Record<string, unknown>, status: number) => assert.deepEqual([b.type, b.status, b.title, typeof b.detail, b.error], ['about:blank', status, STATUS_CODES[status], 'string', b.detail]);

test('a pull request is opened with the installation token, mentions of the bot defanged', async () => {
  const open = (body: unknown) => fetch(`${service}/pulls/acme/widgets`, { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer svc-secret' } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal((await open({ head: 'quack/12-x', base: 'main', title: 't' })).status, 400);
  calls.length = 0;
  const made = await open({ head: 'quack/12-x', base: 'trunk', title: 'feat: x', body: 'ping @quack-app; keep `@quack-app`, @quack-apple, me@quack-app.dev\n\nCloses #12' });
  assert.deepEqual(made, { status: 201, body: { number: 13, url: 'https://github.com/acme/widgets/pull/13' } });
  const sent = calls.find((c) => c.path === '/repos/acme/widgets/pulls')!;
  assert.equal(sent.auth, 'token ghs_test');
  assert.deepEqual(sent.body, { head: 'quack/12-x', base: 'trunk', title: 'feat: x', body: 'ping quack-app; keep `@quack-app`, @quack-apple, me@quack-app.dev\n\nCloses #12' });

  assert.equal((await open({ head: 'quack/12-x', base: 'trunk', title: 'feat: x', body: 'ok', draft: 'yes' })).status, 400);
  assert.equal((await open({ head: 'quack/12-x', base: 'trunk', title: 'feat: x', body: 'ok', labels: [''] })).status, 400);
  calls.length = 0;
  const drafted = await open({ head: 'quack/12-x', base: 'trunk', title: 'feat: x', body: 'ok', draft: true, labels: ['quack:review'] });
  assert.equal(drafted.status, 201);
  assert.equal(calls.find((c) => c.path === '/repos/acme/widgets/pulls')?.body?.draft, true);
  assert.deepEqual(calls.find((c) => c.path === '/repos/acme/widgets/issues/13/labels')?.body, { labels: ['quack:review'] });
});

const credential = (url: string, token = 'svc-secret') =>
  fetch(`${service}/git-credential?url=${encodeURIComponent(url)}`, { headers: { authorization: `Bearer ${token}` } }).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json() }));
const mints = () => calls.filter((c) => c.path.endsWith('/access_tokens'));

test('a git credential is minted for the named repository with contents: write only, and cached until near expiry', async () => {
  calls.length = 0;
  const first = await credential('https://github.com/acme/widgets.git');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.deepEqual([first.body.username, first.body.token], ['x-access-token', 'ghs_scoped_widgets']);
  assert.match(first.body.expiresAt, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.deepEqual(Object.keys(first.body).sort(), ['expiresAt', 'token', 'username']);
  assert.deepEqual(mints().map((c) => c.body), [{ repositories: ['widgets'], permissions: { contents: 'write' } }]);
  assert.equal((await credential('https://github.com/acme/widgets')).body.expiresAt, first.body.expiresAt);
  assert.equal(mints().length, 1, 'the second request uses the cached token');
  assert.equal((await credential('https://github.com/ACME/widgets')).body.token, 'ghs_scoped_widgets', 'the owner cases the same repository');
  assert.equal(mints().length, 1);
  assert.equal((await credential('https://github.com/acme/private.git')).status, 404, 'the app is not installed there');
});

test('a scoped token near expiry is minted again, by the same skew rule as the service token', async () => {
  scopedLifeMs = 30_000;
  try {
    calls.length = 0;
    await credential('https://github.com/acme/other');
    await credential('https://github.com/acme/other');
    assert.equal(mints().length, 2, 'under a minute left is not served from the cache');
  } finally {
    scopedLifeMs = 3600_000;
  }
});

test('a scoped token is never served for another repository, nor used for the service itself', async () => {
  calls.length = 0;
  const widgets = await credential('https://github.com/acme/widgets');
  const other = await credential('https://github.com/acme/other.git');
  assert.deepEqual([widgets.body.token, other.body.token], ['ghs_scoped_widgets', 'ghs_scoped_other']);
  assert.deepEqual(mints().map((c) => c.body?.repositories), [['other']], 'widgets was cached; other minted for itself');
  assert.equal((await credential('https://github.com/acme/widgets')).body.token, 'ghs_scoped_widgets', 'and widgets is still its own');
});

test("the service's own calls keep the full installation token, cached apart from a session's scoped one", async () => {
  const fresh = await listen(serveApp(createGithubService(githubApp({ appId: '123', privateKey, apiUrl: github }), config)));
  calls.length = 0;
  const scoped = await fetch(`${fresh}/git-credential?url=${encodeURIComponent('https://github.com/acme/widgets')}`).then((r) => r.json());
  assert.equal(scoped.token, 'ghs_scoped_widgets');
  assert.equal((await fetch(`${fresh}/pulls/acme/widgets/7/head`)).status, 200);
  assert.deepEqual(mints().map((c) => c.body), [{ repositories: ['widgets'], permissions: { contents: 'write' } }, undefined], 'the service minted its own token with no repositories or permissions');
  assert.ok(calls.filter((c) => c.path.startsWith('/repos/acme/widgets/pulls/7')).every((c) => c.auth === 'token ghs_test'));
  await fetch(`${fresh}/pulls/acme/widgets/7/head`);
  assert.equal(mints().length, 2, 'each cache serves its own');
});

test('a git credential url that is not exactly a github.com repository mints nothing', async () => {
  calls.length = 0;
  for (const url of [
    'https://gitlab.com/acme/widgets.git', 'https://github.com.evil.example/acme/widgets', 'https://evil.example/github.com/acme/widgets', 'https://github.com@evil.example/acme/widgets',
    'https://notgithub.com/acme/widgets', 'https://github.com/acme/widgets/extra', 'https://github.com/acme/widgets/tree/main', 'https://github.com/acme', 'https://github.com/', 'https://github.com/acme/.git', 'not a url', '',
  ]) {
    const r = await credential(url);
    assert.equal(r.status, 404, url);
    problemShape(r.body, 404);
  }
  assert.deepEqual(calls, [], 'nothing reached GitHub');
  assert.equal((await credential('https://github.com/acme/widgets/')).status, 200, 'a trailing slash is still the repository');
});

test('a git credential refusal is a problem document', async () => {
  assert.equal((await credential('https://github.com/acme/private')).headers.get('content-type'), 'application/problem+json');
});

test('a sealed review is posted with the installation token, never handed to the session', async () => {
  assert.equal((await postTo({ event: 'MERGE', body: 'x' })).status, 400);
  const posted = await postTo({ commitId: 'abc1230000000000000000000000000000000000', event: 'REQUEST_CHANGES', body: '## Verdict\nrequest_changes' });
  assert.equal(posted.status, 201);
  assert.equal(posted.body.url, 'https://github.com/acme/widgets/pull/7#review-9');
  const sent = calls.findLast((c) => c.path.endsWith('/reviews'))!;
  assert.match(sent.body?.body ?? '', /^## Verdict\nrequest_changes\n\n<!-- quack-delivery: rq-\d+ -->$/);
  assert.deepEqual({ ...sent.body, body: undefined }, { event: 'REQUEST_CHANGES', body: undefined, commit_id: 'abc1230000000000000000000000000000000000' });
});

test('posting a review minimizes the app\u2019s earlier ones with a node id; a person\u2019s and the new review are left alone', async () => {
  const mine = review(51, 'quack-app[bot]', 'COMMENTED', 'earlier', 'old111', 'node-bot-1');
  const theirs = review(52, 'maria', 'COMMENTED', 'still open', 'old111', 'node-human-1');
  reviews.push(mine, theirs);
  calls.length = 0;
  try {
    assert.equal((await postTo({ commitId: 'abc1230000000000000000000000000000000000', event: 'APPROVE', body: '## Verdict\napprove' })).status, 201);
    const minimized = calls.filter((c) => c.path === '/graphql');
    assert.equal(minimized.length, 1, 'the bot\u2019s other review has no node id; maria\u2019s is not the app\u2019s');
    assert.match(minimized[0].body?.query ?? '', /minimizeComment[\s\S]*OUTDATED/);
    assert.deepEqual(minimized[0].body?.variables, { id: 'node-bot-1' });
    assert.equal(minimized[0].auth, 'token ghs_test');
    assert.equal(minimized[0].version, undefined, 'GraphQL gets no REST version header');
  } finally {
    reviews.splice(reviews.indexOf(mine), 1);
    reviews.splice(reviews.indexOf(theirs), 1);
  }
});

test('a GraphQL failure minimizing old reviews is warned, never fails the post', async () => {
  const mine = review(53, 'quack-app[bot]', 'COMMENTED', 'earlier', 'old111', 'node-bot-2');
  reviews.push(mine);
  graphqlErrors = true;
  try {
    const posted = await postTo({ commitId: 'abc1230000000000000000000000000000000000', event: 'APPROVE', body: '## Verdict\napprove' });
    assert.equal(posted.status, 201);
    assert.deepEqual(posted.body, { id: 9, url: 'https://github.com/acme/widgets/pull/7#review-9' });
  } finally {
    graphqlErrors = false;
    reviews.splice(reviews.indexOf(mine), 1);
  }
});

test("an approve on the app's own pull request posts as a comment that leads with the verdict", async () => {
  const res = await postTo({ target: 'acme/widgets/14', commitId: 'abc1230000000000000000000000000000000000', event: 'APPROVE', body: '## Verdict\napprove' });
  assert.equal(res.status, 201);
  const sent = calls.findLast((c) => c.path.endsWith('/reviews'))!;
  assert.equal(sent.body?.event, 'COMMENT');
  assert.match(sent.body?.body ?? '', /^\*\*Verdict: approve\.\*\* .*\n\n## Verdict\napprove\n\n<!-- quack-delivery: rq-\d+ -->$/);
});

test("a PR edit sets the title and body with the installation token, mentions stripped", async () => {
  const edit = (body: unknown) => fetch(`${service}/pulls/acme/widgets/7`, { method: 'PATCH', body: JSON.stringify(body), headers: { authorization: 'Bearer svc-secret' } }).then((r) => r.status);
  assert.equal(await edit({ body: 'no title' }), 400);
  assert.equal(await edit({ title: 'fix: x', body: 'ping @quack-app\n\nFixes #3' }), 200);
  const sent = calls.findLast((c) => c.method === 'PATCH')!;
  assert.deepEqual([sent.path, sent.auth, sent.body], ['/repos/acme/widgets/pulls/7', 'token ghs_test', { title: 'fix: x', body: 'ping quack-app\n\nFixes #3' }]);
  const gone = await fetch(`${service}/pulls/acme/widgets/404`, { method: 'PATCH', body: JSON.stringify({ title: 't', body: 'b' }), headers: { authorization: 'Bearer svc-secret' } });
  assert.notEqual(gone.status, 200, 'a vanished pull request is not reported as edited');
});

test('owner and repo parse only from github.com URLs', () => {
  assert.deepEqual(ownerRepo('https://github.com/acme/widgets.git'), { owner: 'acme', repo: 'widgets' });
  assert.equal(ownerRepo('https://evil.com/acme/widgets'), undefined);
  assert.equal(ownerRepo('not a url'), undefined);
});

test('a pull request record carries every check run, past the first page', async () => {
  const res = await fetch(`${service}/pulls/acme/widgets/7`, { headers: { authorization: 'Bearer svc-secret' } });
  const pr = await res.json();
  assert.equal(pr.checks.length, 150);
  assert.deepEqual(pr.checks.filter((c: { conclusion?: string; name?: string }) => c.conclusion === 'failure').map((c: { name?: string }) => c.name), ['c2-49']);
  assert.deepEqual(pr.linkedIssues.map((i: { number: number }) => i.number), [3]);
});

test('a pull request record carries the open review feedback: latest human requests, unresolved threads only', async () => {
  const pr = await (await fetch(`${service}/pulls/acme/widgets/7`, { headers: { authorization: 'Bearer svc-secret' } })).json();
  assert.deepEqual(pr.feedback.reviews.map((r: { author: string; state: string; current: boolean }) => [r.author, r.state, r.current]), [['maria', 'CHANGES_REQUESTED', false], ['lee', 'COMMENTED', true]]);
  assert.deepEqual(pr.feedback.comments, [{ author: 'maria', path: 'app.ts', line: 4, body: 'Off by one.' }]);
  assert.equal(pr.feedback.commentsError, undefined);
  assert.equal(calls.findLast((c) => c.path === '/graphql')!.version, undefined, 'GraphQL gets no REST version header');
  assert.equal(calls.findLast((c) => c.path.includes('/reviews?'))!.version, '2022-11-28');
});

test("a pull request record carries the app's own inline comments with their replies, read across pages", async () => {
  const pr = await (await fetch(`${service}/pulls/acme/widgets/7`, { headers: { authorization: 'Bearer svc-secret' } })).json();
  assert.deepEqual(pr.feedback.ownThreads, [{ id: 800, path: 'app.ts', line: 4, commit: 'old999', at: '2026-11-09T22:58:00Z', outdated: false, body: 'question: exposed?', replies: [{ author: 'dev', at: '2026-11-09T23:01:00Z', body: 'Checked on prod.' }], repliesCut: 0 }]);
  assert.equal(pr.feedback.ownThreadsCut, 0);
  assert.equal(pr.feedback.botLogin, 'quack-app[bot]');
});

test('a GraphQL-resolved own thread is marked resolved on ownThreads', async () => {
  threads.push(thread(true, 'app.ts', 'question: exposed?', 'quack-app[bot]', 800));
  try {
    const pr = await (await fetch(`${service}/pulls/acme/widgets/7`, { headers: { authorization: 'Bearer svc-secret' } })).json();
    assert.equal(pr.feedback.ownThreads[0].resolved, true);
  } finally {
    threads.pop();
  }
});

test("a failed read of the app's own comments leaves the record readable, with the failure noted", async () => {
  reviewCommentsDown = true;
  try {
    const res = await fetch(`${service}/pulls/acme/widgets/7`, { headers: { authorization: 'Bearer svc-secret' } });
    assert.equal(res.status, 200);
    const pr = await res.json();
    assert.equal(pr.headSha, 'abc1230000000000000000000000000000000000');
    assert.equal(pr.feedback.ownThreads, undefined);
    assert.match(pr.feedback.ownThreadsError, /comments\?sort=created.*: 503/);
  } finally {
    reviewCommentsDown = false;
  }
});

test('GraphQL errors in a 200 answer are reported, not read as no threads', async () => {
  graphqlErrors = true;
  try {
    const pr = await (await fetch(`${service}/pulls/acme/widgets/7`, { headers: { authorization: 'Bearer svc-secret' } })).json();
    assert.deepEqual(pr.feedback.comments, []);
    assert.equal(pr.feedback.commentsError, 'Resource not accessible by integration');
  } finally {
    graphqlErrors = false;
  }
});

test('a commit with more check runs than the service reads is refused, not reviewed against part of its CI', async () => {
  const res = await fetch(`${service}/pulls/acme/widgets/8`, { headers: { authorization: 'Bearer svc-secret' } });
  assert.equal(res.status, 500, 'a limit here, not a GitHub outage to retry');
  assert.match((await res.json()).error, /more than 1000 check runs on full111/);
});

test('only a promoted agent can back the unattended trigger', async () => {
  await assertPromoted(distributor, 'reviewer');
  await assert.rejects(assertPromoted(distributor, 'researcher'), /researcher is draft/);
  await assert.rejects(assertPromoted(distributor, 'ghost'), /not registered/);

  // Profile aliases not listed at top-level GET /agents fall back to GET /agents/<name>, retrying transient 5xx.
  let profileStatus = 'promoted';
  let detailFails = 1;
  const profileDist = await listen(createServer((req, res) => {
    if (req.url === '/agents') return res.end(JSON.stringify({ agents: [{ name: 'quack', status: profileStatus, profiles: ['quack.reviewer'] }] }));
    if (req.url === '/agents/reviewer') {
      if (detailFails-- > 0) return res.writeHead(503).end();
      return res.end(JSON.stringify({ name: 'quack.reviewer', status: profileStatus }));
    }
    res.writeHead(404).end();
  }));
  await assertPromoted(profileDist, 'reviewer', async () => {});
  assert.equal(detailFails, -1, 'retried the transient 503 on GET /agents/<name>');
  profileStatus = 'draft';
  await assert.rejects(assertPromoted(profileDist, 'reviewer'), /reviewer is draft/);
  await assert.rejects(assertPromoted(profileDist, 'ghost'), /not registered/);
});

test('an unreachable distributor is retried with capped backoff, then the promotion check applies', async () => {
  const delays: number[] = [];
  const stop = new Error('stop retrying');
  const sleep = async (ms: number) => { delays.push(ms); if (delays.length === 7) throw stop; };
  await assert.rejects(assertPromoted('http://127.0.0.1:1', 'reviewer', sleep), stop);
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);

  let up = false;
  const url = await listen(createServer((_req, res) => { if (up) res.end(JSON.stringify({ agents: [{ name: 'reviewer', status: 'draft' }] })); else res.writeHead(503).end(); }));
  await assert.rejects(assertPromoted(url, 'reviewer', async () => { up = true; }), /reviewer is draft/);
});

test('a review posts its inline comments on the right side, mentions stripped; a 422 refusal posts the review as written, an outage is not retried', async () => {
  const post = (comments: unknown[]) => postTo({ commitId: 'abc1230000000000000000000000000000000000', event: 'COMMENT', body: 'cc @quack-app', comments }).then((r) => r.status);
  assert.equal(await post([{ path: 'src/a.ts', line: 3, body: '**nit**: ping @quack-app' }]), 201);
  assert.deepEqual(calls.findLast((c) => c.path.endsWith('/reviews'))!.body, { event: 'COMMENT', body: `cc quack-app${mark()}`, commit_id: 'abc1230000000000000000000000000000000000', comments: [{ path: 'src/a.ts', line: 3, side: 'RIGHT', body: '**nit**: ping quack-app' }] });
  const refused = [{ path: 'gone.ts', line: 3, body: '**nit**: lost?' }];
  const posts = () => calls.filter((c) => c.path.endsWith('/reviews')).length;
  const before = posts();
  const fallback = await postTo({ event: 'COMMENT', body: 'listed inline', fallbackBody: 'as written, @quack-app', comments: refused });
  assert.equal(fallback.status, 201);
  assert.equal(posts() - before, 2);
  assert.deepEqual(calls.findLast((c) => c.path.endsWith('/reviews'))!.body, { event: 'COMMENT', body: `as written, quack-app${mark()}` });
  // An outage is not a refusal: one attempt, a 502 to the session, nothing marked posted.
  const down = await postTo({ event: 'COMMENT', body: 'x', fallbackBody: 'y', comments: [{ path: 'down.ts', line: 1, body: 'n' }] });
  assert.equal(down.status, 502);
  assert.equal(posts() - before, 3);
});

test('a review delivery whose answer was lost is found on retry, not posted twice', async () => {
  const review = { target: 'acme/widgets/15', commitId: 'abc1230000000000000000000000000000000000', event: 'REQUEST_CHANGES', body: '## Verdict\nrequest_changes', requestId: 'conv-1/v1' };
  const first = await postTo(review);
  assert.equal(first.status, 201);
  assert.match(posted15[0].body ?? '', /\n\n<!-- quack-delivery: conv-1%2Fv1 -->$/);
  const again = await postTo(review);
  assert.deepEqual([again.status, again.body.url], [200, first.body.url]);
  assert.equal(posted15.length, 1, 'GitHub got one review');
  assert.equal((await postTo({ ...review, requestId: 'conv-1/v2' })).status, 201, 'another request posts');
  assert.equal(posted15.length, 2);
});

test('a deleted linked issue is absent from the record, not a failed read', async () => {
  const res = await fetch(`${service}/pulls/acme/widgets/16`, { headers: { authorization: 'Bearer svc-secret' } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).linkedIssues.map((i: { number: number }) => i.number), [3]);
});

test('the head route reads the pull request once, without its checks, reviews or issues', async () => {
  await fetch(`${service}/pulls/acme/widgets/7/head`, { headers: { authorization: 'Bearer svc-secret' } });
  const before = calls.length;
  const res = await fetch(`${service}/pulls/acme/widgets/7/head`, { headers: { authorization: 'Bearer svc-secret' } });
  assert.deepEqual(await res.json(), { headSha: 'abc1230000000000000000000000000000000000', body: 'Fixes #3' });
  assert.deepEqual(calls.slice(before).map((c) => c.path), ['/repos/acme/widgets/pulls/7']);
  const privRes = await fetch(`${service}/pulls/acme/widgets/8/head`, { headers: { authorization: 'Bearer svc-secret' } });
  assert.deepEqual(await privRes.json(), { headSha: 'full111', body: '', private: true });
  assert.equal((await fetch(`${service}/pulls/acme/widgets/404/head`)).status, 404);
});

const mirror = (path: string) => fetch(`${service}/repos/${path}`).then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), body: (await r.json()) as { state?: string; merged?: boolean; html_url?: string } }));
const reads = (n: number) => calls.filter((c) => c.path === `/repos/acme/widgets/pulls/${n}`).length;

// The first event off a stream, skipping keepalive comments.
async function nextEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let text = '';
  while (!/^event: .*\ndata: .*\n\n/m.test(text)) text += new TextDecoder().decode((await reader.read()).value);
  const [, name, data] = /^event: (.*)\ndata: (.*)$/m.exec(text)!;
  return { name, data: JSON.parse(data) };
}

test('closed and reopened webhooks write the mirrored PR, publish it as a pull_request event, and emit domain events', async () => {
  emitted.length = 0;
  const stream = await fetch(`${service}/events`);
  const reader = stream.body!.getReader();
  const closed = (n: number, merged: boolean) => ({ action: 'closed', pull_request: { ...pr, number: n, state: 'closed', merged, merged_at: merged ? '2026-11-03T10:00:00Z' : null, closed_at: '2026-11-03T10:00:00Z', html_url: `https://github.com/acme/widgets/pull/${n}`, labels: [{ name: 'quack:review' }] }, repository });
  assert.equal(await deliver('pull_request', closed(20, true), { id: 'd-c1' }), 200);
  assert.deepEqual(await nextEvent(reader), { name: 'pull_request', data: { action: 'closed', repository: { full_name: 'acme/widgets' }, pull_request: { number: 20, state: 'closed', merged: true, merged_at: '2026-11-03T10:00:00Z', closed_at: '2026-11-03T10:00:00Z', html_url: 'https://github.com/acme/widgets/pull/20', title: 'Fix the cache' } } });
  await reader.cancel();
  assert.equal(await deliver('pull_request', closed(21, false), { id: 'd-c2' }), 200);
  const reopened = (n: number) => ({ action: 'reopened', pull_request: { ...pr, number: n, state: 'open', merged: false, html_url: `https://github.com/acme/widgets/pull/${n}` }, repository });
  assert.equal(await deliver('pull_request', reopened(22), { id: 'd-c3' }), 200);
  assert.deepEqual(emitted.map((e) => [e.type, e.data.merged]), [['github.pr.closed', true], ['github.pr.closed', false], ['github.pr.reopened', undefined]]);
  for (const [i, p] of [closed(23, false), reopened(23)].entries()) await deliver('pull_request', p, { id: `d-r${i}` });
  const before = calls.length;
  const got = await Promise.all(['acme/widgets/pulls/20', 'ACME/Widgets/pulls/21', 'acme/widgets/pulls/22', 'acme/WIDGETS/pulls/23'].map(mirror));
  assert.equal(calls.length, before, 'webhook writes need no GitHub read');
  assert.deepEqual(got.map((g) => [g.body.state, g.body.merged]), [['closed', true], ['closed', false], ['open', false], ['open', false]]);
  assert.equal(got[1].body.html_url, 'https://github.com/acme/widgets/pull/21', "GitHub's casing, not the request's");
});

test('the mirror reads an unseen PR from GitHub once, in GitHub\'s field names; merged and closed stay cached', async () => {
  const first = await Promise.all(['acme/widgets/pulls/9', 'acme/widgets/pulls/10', 'acme/widgets/pulls/11'].map(mirror));
  assert.deepEqual(first[0], { status: 200, type: 'application/json', body: { number: 9, state: 'closed', merged: true, merged_at: '2026-11-01T00:00:00Z', closed_at: '2026-11-01T00:00:00Z', html_url: 'https://github.com/acme/widgets/pull/9', title: 'Fix the cache' } });
  assert.deepEqual(first.map((f) => f.body.state), ['closed', 'closed', 'open']);
  await Promise.all(['acme/widgets/pulls/9', 'Acme/widgets/pulls/10', 'acme/widgets/pulls/11'].map(mirror));
  assert.deepEqual([reads(9), reads(10), reads(11)], [1, 1, 1]);
});

test('the mirror answers problem+json: 404 for a repo without the app or an unknown PR, 502 when GitHub fails', async () => {
  const [noApp, unknown, down] = await Promise.all(['acme/private/pulls/1', 'acme/widgets/pulls/404', 'acme/widgets/pulls/19'].map(mirror));
  assert.deepEqual([noApp.status, noApp.type, unknown.status, unknown.type, down.status, down.type], [404, 'application/problem+json', 404, 'application/problem+json', 502, 'application/problem+json']);
  assert.equal((await fetch(`${service}/pulls?keys=acme/widgets%2310`)).status, 404, 'the keyed lookup is gone');
});

test('a GitHub outage serves a stored PR as stale, with its Age; with nothing stored it is a 502, or a 503 with Retry-After for a rate limit', async () => {
  const statesFile = join(mkdtempSync(join(tmpdir(), 'pulls-')), 'p.json');
  const checked = Date.now() - 11 * 60_000;
  writeFileSync(statesFile, JSON.stringify({ 'acme/widgets#24': { number: 24, state: 'open', merged: false, merged_at: null, closed_at: null, html_url: 'https://github.com/acme/widgets/pull/24', title: 't', checked } }));
  const svc = await listen(serveApp(createGithubService(githubApp({ appId: '123', privateKey, apiUrl: github }), { ...config, statesFile })));
  const stale = await fetch(`${svc}/repos/acme/widgets/pulls/24`);
  assert.deepEqual([stale.status, ((await stale.json()) as { state?: string }).state, stale.headers.get('warning')], [200, 'open', '110 - "Response is Stale"']);
  assert.ok(Number(stale.headers.get('age')) >= 660, `age ${stale.headers.get('age')}`);
  const none = await fetch(`${svc}/repos/acme/widgets/pulls/25`);
  assert.deepEqual([none.status, none.headers.get('content-type')], [502, 'application/problem+json']);
  const limited = await fetch(`${svc}/repos/acme/widgets/pulls/26`);
  assert.deepEqual([limited.status, limited.headers.get('retry-after'), limited.headers.get('content-type')], [503, '3600', 'application/problem+json']);
});

test('an oversized body is a 413 problem', async () => {
  const r = await fetch(`${service}/pulls/acme/widgets/7/reviews`, { method: 'POST', body: 'x'.repeat(6 << 20) });
  assert.deepEqual([r.status, r.headers.get('content-type')], [413, 'application/problem+json']);
});



test('the pre-contract routes are gone: POST /reviews and POST /pulls answer 404', async () => {
  const auth = { authorization: 'Bearer svc-secret' };
  const old = await fetch(`${service}/reviews`, { method: 'POST', headers: auth, body: JSON.stringify({ owner: 'acme', repo: 'widgets', number: 7, event: 'COMMENT', body: 'x', requestId: 'r' }) });
  assert.equal(old.status, 404);
  assert.equal(old.headers.get('content-type'), 'application/problem+json');
  assert.equal((await fetch(`${service}/pulls`, { method: 'POST', headers: auth, body: JSON.stringify({ owner: 'acme', repo: 'widgets', head: 'h', base: 'b', title: 't', body: '' }) })).status, 404);
  assert.equal((await fetch(`${service}/pulls/acme/widgets/7/reviews`, { headers: auth })).status, 404, 'reviews are posted, not read');
});

test('a review needs a requestId, and bodies are closed: an undeclared field is a 400 problem', async () => {
  const base = { event: 'COMMENT', body: 'x' };
  const without = await reviewAt('acme/widgets/7', base);
  assert.equal(without.status, 400);
  problemShape(await without.json(), 400);
  for (const bad of [{ requestId: '' }, { requestId: 3 }, { requestId: 'r', owner: 'acme' }, { requestId: 'r', deliveryId: 'r' }, { requestId: 'r', comments: [{ path: 'a', line: 1, body: 'b', side: 'LEFT' }] }, { requestId: 'r', comments: [{ path: 'a', body: 'b' }] }, { requestId: 'r', comments: 'x' }, { requestId: 'r', commitId: 1 }]) {
    assert.equal((await reviewAt('acme/widgets/7', { ...base, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await reviewAt('acme/widgets/7', [])).status, 400);
  assert.equal((await reviewAt('acme/widgets/7', '{not json')).status, 400, 'a body that is not JSON');
});

test('a repeat of a requestId returns the first post even when the event, body or commit differ, and posts nothing', async () => {
  const first = await postTo({ target: 'acme/widgets/15', commitId: 'abc1230000000000000000000000000000000000', event: 'REQUEST_CHANGES', body: 'first', requestId: 'conv-2/v1' });
  assert.equal(first.status, 201);
  const before = posted15.length;
  const again = await postTo({ target: 'acme/widgets/15', commitId: 'def456', event: 'APPROVE', body: 'second', requestId: 'conv-2/v1' });
  assert.deepEqual([again.status, again.body], [200, { id: first.body.id, url: first.body.url }]);
  assert.equal(posted15.length, before, 'the upstream got no second review');
});

const STALE = 'def456' + '0'.repeat(34);
const reviewPosts = () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/reviews')).length;

test('a full commitId that is not the live head is a 409 naming the live head, and nothing posts', async () => {
  const before = reviewPosts();
  const stale = await postTo({ commitId: STALE, event: 'APPROVE', body: '## Verdict\napprove' });
  assert.equal(stale.status, 409);
  problemShape(stale.body, 409);
  assert.equal(stale.body.liveHead, 'abc1230000000000000000000000000000000000');
  assert.match(stale.body.detail, /the live head is abc1230000000000000000000000000000000000$/);
  assert.equal(reviewPosts(), before, 'GitHub got no review');
});

test('a commitId that is not a full lowercase sha is a 400, and nothing posts', async () => {
  const before = reviewPosts();
  for (const commitId of ['abc123', 'ABC1230000000000000000000000000000000000', 'abc12300000000000000000000000000000000000', '']) {
    const r = await postTo({ commitId, event: 'COMMENT', body: 'x' });
    assert.equal(r.status, 400, commitId);
    problemShape(r.body, 400);
  }
  assert.equal(reviewPosts(), before);
});

test('a repeat of a posted requestId answers 200 even when its commitId is stale or short', async () => {
  const first = await postTo({ target: 'acme/widgets/15', commitId: 'abc1230000000000000000000000000000000000', event: 'COMMENT', body: 'first', requestId: 'conv-3/v1' });
  assert.equal(first.status, 201);
  for (const commitId of [STALE, 'def456']) {
    const again = await postTo({ target: 'acme/widgets/15', commitId, event: 'COMMENT', body: 'first', requestId: 'conv-3/v1' });
    assert.deepEqual([again.status, again.body], [200, first.body], commitId);
  }
});

test('a commitId naming a pull request that cannot be read is a 404 problem, and nothing posts', async () => {
  const before = reviewPosts();
  const gone = await postTo({ target: 'acme/widgets/29', commitId: STALE, event: 'APPROVE', body: '## Verdict\napprove' });
  problemShape(gone.body, 404);
  assert.equal(gone.body.detail, 'no such pull request');
  assert.equal(reviewPosts(), before, 'GitHub got no review');
});

test("GitHub's own 409 on the post passes through as a plain problem with no liveHead", async () => {
  const refused = await postTo({ target: 'acme/widgets/28', commitId: 'abc1230000000000000000000000000000000000', event: 'COMMENT', body: 'x' });
  assert.equal(refused.status, 409, 'the commitId is the live head, so the guard lets it through to GitHub');
  problemShape(refused.body, 409);
  assert.equal('liveHead' in refused.body, false);
});

test('a pull request is opened and edited under closed bodies, errors as problems', async () => {
  const auth = { authorization: 'Bearer svc-secret' };
  const open = (body: unknown, target = 'acme/widgets') => fetch(`${service}/pulls/${target}`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  const full = { head: 'h', base: 'b', title: 't', body: '' };
  assert.equal((await open(full)).status, 201, 'an empty body is declared valid');
  for (const bad of [{ ...full, owner: 'acme' }, { ...full, title: '' }, { ...full, body: undefined }, { ...full, extra: 1 }]) {
    const r = await open(bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    problemShape(await r.json(), 400);
  }
  const edit = (body: unknown) => fetch(`${service}/pulls/acme/widgets/7`, { method: 'PATCH', headers: auth, body: JSON.stringify(body) }).then((r) => r.status);
  assert.equal(await edit({ title: 't', body: 'b', number: 7 }), 400);
  assert.equal(await edit({ title: 't', body: 'b' }), 200);
  const missing = await fetch(`${service}/pulls/acme/widgets/404`, { method: 'PATCH', headers: auth, body: JSON.stringify({ title: 't', body: 'b' }) });
  assert.equal(missing.status, 404);
  problemShape(await missing.json(), 404);
});

test('an upstream outage is a 502 problem and a refusal keeps its status, as problem+json', async () => {
  const outage = await fetch(`${service}/pulls/acme/widgets/25/head`);
  assert.equal(outage.headers.get('content-type'), 'application/problem+json');
  assert.equal(outage.status, 502);
  problemShape(await outage.json(), 502);
  const limited = await fetch(`${service}/pulls/acme/widgets/26/head`);
  assert.deepEqual([limited.status, limited.headers.get('retry-after'), limited.headers.get('content-type')], [503, '3600', 'application/problem+json']);
  const refused = await postTo({ target: 'acme/widgets/18', event: 'COMMENT', body: 'x' });
  assert.equal(refused.status, 422);
  problemShape(refused.body, 422);
});
