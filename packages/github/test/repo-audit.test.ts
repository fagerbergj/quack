import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseStep } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { Artifacts, loadSkillsDir, serveApp } from '@quack/sdk';
import { appClient } from '@quack/sdk/testing';
import { openSession } from '@quack/session';
import { githubApp, GithubError, type GithubApp, type InstalledRepo } from '../src/app.ts';
import { createGithubService, githubSessionExtensions, manifest, parsePrArtifact, PR_KIND, PullRequestDoc } from '../src/index.ts';
import { answerApproval, call, cleanup, openGithubSession, record, remotes, sh, tmp } from './fixtures.ts';

const cleanups: Array<() => void> = [];
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  await cleanup();
});

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

test('githubApp.listInstallationRepos paginates installations and repos, reuses tokens, filters archived/forks, dedupes, and sorts by pushedAt DESC', async () => {
  const tokenMints: number[] = [];
  const doFetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^http:\/\/gh/, '');
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path === '/app/installations?per_page=100') {
      return jsonRes(200, [{ id: 10 }], { link: '<http://gh/app/installations?per_page=100&page=2>; rel="next"' });
    }
    if (method === 'GET' && path === '/app/installations?per_page=100&page=2') {
      return jsonRes(200, [{ id: 20 }]);
    }
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (method === 'POST' && mint) {
      const id = Number(mint[1]);
      tokenMints.push(id);
      return jsonRes(201, { token: `tok-${id}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    if (method === 'GET' && path === '/installation/repositories?per_page=100' && auth === 'token tok-10') {
      return jsonRes(
        200,
        {
          repositories: [
            { full_name: 'acme/old', name: 'old', owner: { login: 'acme' }, default_branch: 'main', language: 'Go', archived: false, fork: false, private: true, pushed_at: '2026-01-01T00:00:00Z' },
            { full_name: 'acme/archived-repo', name: 'archived-repo', owner: { login: 'acme' }, default_branch: 'main', language: 'TS', archived: true, fork: false, private: false, pushed_at: '2026-05-01T00:00:00Z' },
            { full_name: 'acme/forked-repo', name: 'forked-repo', owner: { login: 'acme' }, default_branch: 'main', language: 'TS', archived: false, fork: true, private: false, pushed_at: '2026-05-02T00:00:00Z' },
          ],
        },
        { link: '<http://gh/installation/repositories?per_page=100&page=2>; rel="next"' },
      );
    }
    if (method === 'GET' && path === '/installation/repositories?per_page=100&page=2' && auth === 'token tok-10') {
      return jsonRes(200, {
        repositories: [
          { full_name: 'acme/newest', name: 'newest', owner: { login: 'acme' }, default_branch: 'trunk', language: 'TypeScript', archived: false, fork: false, private: false, pushed_at: '2026-05-03T12:00:00Z' },
          { full_name: 'acme/unpushed', name: 'unpushed', owner: { login: 'acme' }, default_branch: 'main', language: null, archived: false, fork: false, private: false, pushed_at: null },
        ],
      });
    }
    if (method === 'GET' && path === '/installation/repositories?per_page=100' && auth === 'token tok-20') {
      return jsonRes(200, {
        repositories: [
          // Duplicate of acme/old (different casing) should deduplicate.
          { full_name: 'Acme/Old', name: 'Old', owner: { login: 'Acme' }, default_branch: 'main', language: 'Go', archived: false, fork: false, private: true, pushed_at: '2026-01-01T00:00:00Z' },
          { full_name: 'beta/mid', name: 'mid', owner: { login: 'beta' }, default_branch: 'main', language: 'Python', archived: false, fork: false, private: true, pushed_at: '2026-03-15T00:00:00Z' },
        ],
      });
    }
    return jsonRes(404, { message: `unexpected ${method} ${path}` });
  }) as unknown as typeof fetch;

  const app = githubApp({ appId: '1', privateKey, apiUrl: 'http://gh' }, doFetch);
  const repos = await app.listInstallationRepos();
  assert.deepEqual(
    repos.map((r) => [r.fullName.toLowerCase(), r.defaultBranch, r.pushedAt]),
    [
      ['acme/newest', 'trunk', '2026-05-03T12:00:00Z'],
      ['beta/mid', 'main', '2026-03-15T00:00:00Z'],
      ['acme/old', 'main', '2026-01-01T00:00:00Z'],
      ['acme/unpushed', 'main', null],
    ],
  );
  assert.deepEqual(tokenMints, [10, 20]);

  // Second call reuses the cached installation tokens instead of minting again.
  await app.listInstallationRepos();
  assert.deepEqual(tokenMints, [10, 20]);
});

test('githubApp.listInstallationRepos isolates per-installation failures and throws only when every installation fails', async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    const partialFetch = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^http:\/\/gh/, '');
      const method = init?.method ?? 'GET';
      if (method === 'GET' && path === '/app/installations?per_page=100') return jsonRes(200, [{ id: 10 }, { id: 20 }]);
      if (method === 'POST' && path === '/app/installations/10/access_tokens') return jsonRes(403, { message: 'suspended' });
      if (method === 'POST' && path === '/app/installations/20/access_tokens') {
        return jsonRes(201, { token: 'tok-20', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (method === 'GET' && path === '/installation/repositories?per_page=100') {
        return jsonRes(200, {
          repositories: [
            { full_name: 'beta/healthy', name: 'healthy', owner: { login: 'beta' }, default_branch: 'main', language: 'Go', archived: false, fork: false, private: false, pushed_at: '2026-05-03T00:00:00Z' },
          ],
        });
      }
      return jsonRes(404, {});
    }) as unknown as typeof fetch;

    const partial = githubApp({ appId: '1', privateKey, apiUrl: 'http://gh' }, partialFetch);
    const repos = await partial.listInstallationRepos();
    assert.deepEqual(repos.map((r) => r.fullName), ['beta/healthy']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /installation 10/);

    const allFailFetch = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^http:\/\/gh/, '');
      const method = init?.method ?? 'GET';
      if (method === 'GET' && path === '/app/installations?per_page=100') return jsonRes(200, [{ id: 10 }, { id: 20 }]);
      return jsonRes(500, { message: 'upstream error' });
    }) as unknown as typeof fetch;
    const allFail = githubApp({ appId: '1', privateKey, apiUrl: 'http://gh' }, allFailFetch);
    await assert.rejects(() => allFail.listInstallationRepos(), (err: unknown) => err instanceof GithubError && err.status === 500);

    const emptyFetch = (async () => jsonRes(200, [])) as unknown as typeof fetch;
    assert.deepEqual(await githubApp({ appId: '1', privateKey, apiUrl: 'http://gh' }, emptyFetch).listInstallationRepos(), []);
  } finally {
    console.warn = origWarn;
  }
});

test('githubApp.listInstallationRepos preserves page-1 repos if page 2 fails mid-pagination when another installation succeeds', async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  const makeFetch = (installIds: number[]) => (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^http:\/\/gh/, '');
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path === '/app/installations?per_page=100') return jsonRes(200, installIds.map((id) => ({ id })));
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (method === 'POST' && mint) return jsonRes(201, { token: `tok-${mint[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    if (method === 'GET' && path === '/installation/repositories?per_page=100' && auth === 'token tok-10') {
      return jsonRes(
        200,
        { repositories: [{ full_name: 'acme/from-page-1', name: 'from-page-1', owner: { login: 'acme' }, default_branch: 'main', language: 'TS', archived: false, fork: false, private: false, pushed_at: '2026-05-04T00:00:00Z' }] },
        { link: '<http://gh/installation/repositories?per_page=100&page=2>; rel="next"' },
      );
    }
    if (method === 'GET' && path === '/installation/repositories?per_page=100&page=2' && auth === 'token tok-10') {
      return jsonRes(500, { message: 'page 2 outage' });
    }
    if (method === 'GET' && path === '/installation/repositories?per_page=100' && auth === 'token tok-20') {
      return jsonRes(200, {
        repositories: [{ full_name: 'beta/healthy', name: 'healthy', owner: { login: 'beta' }, default_branch: 'main', language: 'Go', archived: false, fork: false, private: false, pushed_at: '2026-05-03T00:00:00Z' }],
      });
    }
    return jsonRes(404, {});
  }) as unknown as typeof fetch;

  try {
    const partial = githubApp({ appId: '1', privateKey, apiUrl: 'http://gh' }, makeFetch([10, 20]));
    const repos = await partial.listInstallationRepos();
    assert.deepEqual(repos.map((r) => r.fullName), ['acme/from-page-1', 'beta/healthy']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /installation 10/);

    const onlyFailing = githubApp({ appId: '1', privateKey, apiUrl: 'http://gh' }, makeFetch([10]));
    await assert.rejects(() => onlyFailing.listInstallationRepos(), (err: unknown) => err instanceof GithubError && err.status === 500);
  } finally {
    console.warn = origWarn;
  }
});

type StubPull = { number: number; title: string; head: { ref: string }; html_url: string };

function fakeApp(opts: {
  repos?: InstalledRepo[];
  listError?: Error;
  repoDetails?: Record<string, { default_branch: string; language: string | null; archived: boolean }>;
  openPulls?: Record<string, StubPull[]>;
  openPullPages?: Record<string, StubPull[][]>;
  pullCalls?: string[];
}): GithubApp {
  return {
    slug: async () => 'quack-bot',
    tokenFor: async () => 'ghs_stub',
    credentialFor: async () => ({ token: 'ghs_stub', expiresAt: '2099-01-01T00:00:00Z' }),
    listInstallationRepos: async () => {
      if (opts.listError) throw opts.listError;
      return opts.repos ?? [];
    },
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    asInstallation: async (owner, repo, method, path) => {
      const slug = `${owner}/${repo}`;
      if (method === 'GET' && path === `/repos/${slug}`) {
        const detail = opts.repoDetails?.[slug];
        return detail ? { status: 200, json: detail, link: '' } : { status: 404, json: undefined, link: '' };
      }
      if (method === 'GET' && path.startsWith(`/repos/${slug}/pulls?`)) {
        opts.pullCalls?.push(path);
        const pages = opts.openPullPages?.[slug];
        if (pages) {
          const page = Number(new URL(path, 'http://gh').searchParams.get('page') ?? '1');
          const link = page < pages.length ? `<http://gh/repos/${slug}/pulls?state=open&per_page=100&page=${page + 1}>; rel="next"` : '';
          return { status: 200, json: pages[page - 1] ?? [], link };
        }
        return { status: 200, json: opts.openPulls?.[slug] ?? [], link: '' };
      }
      return { status: 404, json: undefined, link: '' };
    },
  };
}

test('GET /repos and GET /repos/:owner/:repo return active repos, issueBase overrides, openPulls, and 404 for unknown repos', async () => {
  const sampleRepos: InstalledRepo[] = [
    { fullName: 'acme/widgets', owner: 'acme', repo: 'widgets', defaultBranch: 'main', language: 'TypeScript', archived: false, fork: false, private: false, pushedAt: '2026-05-03T00:00:00Z' },
  ];
  const app = fakeApp({
    repos: sampleRepos,
    repoDetails: {
      'acme/widgets': { default_branch: 'main', language: 'TypeScript', archived: false },
    },
    openPulls: {
      'acme/widgets': [{ number: 42, title: 'chore(test): audit', head: { ref: 'quack/test-audit-2026-05-01' }, html_url: 'https://github.com/acme/widgets/pull/42' }],
    },
  });
  const svc = createGithubService(app, {
    webhookSecret: 'sec',
    distributorUrl: 'http://dist',
    issueBase: { 'Acme/Widgets': 'develop' },
  });
  cleanups.push(() => svc.stop());
  const api = appClient(svc);

  // Confirm /repos and /repos/:owner/:repo are not exposed on the public pages allowlist.
  const isPublic = (targetPath: string) =>
    (manifest.pages ?? []).some((p) => (p.path instanceof RegExp ? p.path.test(targetPath) : p.path === targetPath));
  assert.equal(isPublic('/repos'), false);
  assert.equal(isPublic('/repos/acme/widgets'), false);

  const list = await api.get('/repos');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json, { repos: sampleRepos });

  const detail = await api.get('/repos/acme/widgets');
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.json, {
    owner: 'acme',
    repo: 'widgets',
    fullName: 'acme/widgets',
    defaultBranch: 'main',
    baseRef: 'develop',
    language: 'TypeScript',
    archived: false,
    openPulls: [{ number: 42, title: 'chore(test): audit', headRef: 'quack/test-audit-2026-05-01', url: 'https://github.com/acme/widgets/pull/42' }],
  });

  const missing = await api.get('/repos/acme/missing');
  assert.equal(missing.status, 404);
});

test('github.fanout_repos dispatches deterministic daily sessions, respects exclusions/staleness/branchPrefix, and isolates per-repo failures', async () => {
  const fixedNow = Date.parse('2026-05-03T08:00:00Z');
  const repos: InstalledRepo[] = [
    { fullName: 'acme/active', owner: 'acme', repo: 'active', defaultBranch: 'main', language: 'TypeScript', archived: false, fork: false, private: false, pushedAt: '2026-05-01T00:00:00Z' },
    { fullName: 'acme/excluded', owner: 'acme', repo: 'excluded', defaultBranch: 'main', language: 'Go', archived: false, fork: false, private: false, pushedAt: '2026-05-02T00:00:00Z' },
    { fullName: 'acme/stale', owner: 'acme', repo: 'stale', defaultBranch: 'main', language: 'Rust', archived: false, fork: false, private: false, pushedAt: '2025-12-01T00:00:00Z' },
    { fullName: 'acme/has-pr', owner: 'acme', repo: 'has-pr', defaultBranch: 'main', language: 'TypeScript', archived: false, fork: false, private: false, pushedAt: '2026-05-02T00:00:00Z' },
    { fullName: 'acme/flaky-submit', owner: 'acme', repo: 'flaky-submit', defaultBranch: 'main', language: 'Python', archived: false, fork: false, private: false, pushedAt: '2026-05-02T00:00:00Z' },
  ];
  const submitted: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    submitted.push({ url, body });
    if (url.includes('flaky-submit')) return new Response('unavailable', { status: 503 });
    return new Response('{}', { status: 202 });
  }) as unknown as typeof fetch;

  const app = fakeApp({
    repos,
    openPulls: {
      'acme/has-pr': [{ number: 7, title: 'Weekly audit', head: { ref: 'quack/test-audit-2026-04-26' }, html_url: 'https://github.com/acme/has-pr/pull/7' }],
    },
  });
  const svc = createGithubService(app, { webhookSecret: 'sec', distributorUrl: 'http://dist', fetch: fetchStub, now: () => fixedNow });
  cleanups.push(() => svc.stop());

  // Declared in manifest with all expected params.
  const decl = manifest.triggerActions?.find((a) => a.name === 'fanout_repos');
  assert.deepEqual(decl?.params, ['skill', 'sessionPrefix', 'branchPrefix', 'titlePrefix', 'prompt', 'repo', 'excludeRepos', 'maxActiveDays', 'agent', 'dryRun']);

  // Parameter validation rejects missing required fields and non-positive maxActiveDays.
  assert.equal((await svc.invokeAction!('fanout_repos', { skill: '' }, { trust: 'public' })).status, 400);
  assert.equal((await svc.invokeAction!('fanout_repos', { skill: 'test-audit', sessionPrefix: 'ta', maxActiveDays: 0 }, { trust: 'public' })).status, 400);

  // One succeeds, three skipped (excluded, stale, open PR), one fails submit -> still 200 ok because >=1 succeeded.
  const res = await svc.invokeAction!('fanout_repos', {
    skill: 'test-audit',
    sessionPrefix: 'test-audit',
    branchPrefix: 'quack/test-audit',
    titlePrefix: 'Test Audit',
    prompt: 'Keep PRs small.',
    excludeRepos: 'Acme/Excluded, ',
    maxActiveDays: 30,
  }, { trust: 'public' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0]!.url, 'http://dist/sessions/test-audit%3Aacme%2Factive/invocations?agent=quack&trust=public');
  assert.deepEqual(submitted[0]!.body, {
    title: 'Test Audit: acme/active',
    skills: ['test-audit'],
    input: 'Run test-audit for acme/active.\n\nKeep PRs small.',
    requestId: 'fanout:test-audit:acme/active:2026-05-03',
    whenBusy: 'followUp',
  });

  // A second weekly skill sharing sessionPrefix 'maint' on the same day gets a distinct per-skill requestId, and trust matches repo visibility clamped by caller trust.
  submitted.length = 0;
  const privateRepo: InstalledRepo = { ...repos[0]!, fullName: 'acme/secret', repo: 'secret', private: true };
  const maintApp = fakeApp({ repos: [repos[0]!, privateRepo] });
  const maintSvc = createGithubService(maintApp, { webhookSecret: 'sec', distributorUrl: 'http://dist', fetch: fetchStub, now: () => fixedNow });
  cleanups.push(() => maintSvc.stop());
  await maintSvc.invokeAction!('fanout_repos', { skill: 'test-audit', sessionPrefix: 'maint' }, { trust: 'private' });
  await maintSvc.invokeAction!('fanout_repos', { skill: 'doc-audit', sessionPrefix: 'maint' }, { trust: 'public' });
  assert.equal(submitted.length, 4);
  assert.equal(submitted[0]!.url, 'http://dist/sessions/maint%3Aacme%2Factive/invocations?agent=quack&trust=public');
  assert.equal(submitted[1]!.url, 'http://dist/sessions/maint%3Aacme%2Fsecret/invocations?agent=quack&trust=private');
  assert.equal(submitted[2]!.url, 'http://dist/sessions/maint%3Aacme%2Factive/invocations?agent=quack&trust=public');
  assert.equal(submitted[3]!.url, 'http://dist/sessions/maint%3Aacme%2Fsecret/invocations?agent=quack&trust=public');
  assert.equal(submitted[0]!.body.requestId, 'fanout:test-audit:acme/active:2026-05-03');
  assert.equal(submitted[2]!.body.requestId, 'fanout:doc-audit:acme/active:2026-05-03');
  assert.equal(submitted[0]!.body.whenBusy, 'followUp');
  assert.equal(submitted[2]!.body.whenBusy, 'followUp');

  // When zero eligible repos succeed, returns ok: false, status: 502.
  const allFailSvc = createGithubService(
    fakeApp({ repos: [repos[0]!] }),
    { webhookSecret: 'sec', distributorUrl: 'http://dist', fetch: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch, now: () => fixedNow },
  );
  cleanups.push(() => allFailSvc.stop());
  const failedRes = await allFailSvc.invokeAction!('fanout_repos', { skill: 'test-audit', sessionPrefix: 'test-audit' }, { trust: 'public' });
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.status, 502);

  // When listing repos fails, returns ok: false, status: 502.
  const listFailSvc = createGithubService(
    fakeApp({ listError: new Error('github 502') }),
    { webhookSecret: 'sec', distributorUrl: 'http://dist', now: () => fixedNow },
  );
  cleanups.push(() => listFailSvc.stop());
  const listFail = await listFailSvc.invokeAction!('fanout_repos', { skill: 'test-audit', sessionPrefix: 'test-audit' }, { trust: 'public' });
  assert.equal(listFail.ok, false);
  assert.equal(listFail.status, 502);
});

test('github.fanout_repos supports repo allow-list (single and comma-separated, bypassing maxActiveDays) and dryRun without dispatching', async () => {
  const fixedNow = Date.parse('2026-05-03T08:00:00Z');
  const repos: InstalledRepo[] = [
    { fullName: 'acme/active', owner: 'acme', repo: 'active', defaultBranch: 'main', language: 'TS', archived: false, fork: false, private: false, pushedAt: '2026-05-01T00:00:00Z' },
    { fullName: 'acme/stale', owner: 'acme', repo: 'stale', defaultBranch: 'main', language: 'Rust', archived: false, fork: false, private: false, pushedAt: '2025-10-01T00:00:00Z' },
    { fullName: 'acme/excluded', owner: 'acme', repo: 'excluded', defaultBranch: 'main', language: 'Go', archived: false, fork: false, private: false, pushedAt: '2026-05-02T00:00:00Z' },
    { fullName: 'acme/has-pr', owner: 'acme', repo: 'has-pr', defaultBranch: 'main', language: 'TS', archived: false, fork: false, private: false, pushedAt: '2026-05-02T00:00:00Z' },
  ];
  const submitted: string[] = [];
  const fetchStub = (async (url: string) => { submitted.push(url); return new Response('{}', { status: 202 }); }) as unknown as typeof fetch;
  const app = fakeApp({
    repos,
    openPulls: {
      'acme/has-pr': [{ number: 7, title: 'Weekly audit', head: { ref: 'quack/test-audit-2026-04-26' }, html_url: 'https://github.com/acme/has-pr/pull/7' }],
    },
  });
  const svc = createGithubService(app, { webhookSecret: 'sec', distributorUrl: 'http://dist', fetch: fetchStub, now: () => fixedNow });
  cleanups.push(() => svc.stop());

  assert.equal((await svc.invokeAction!('fanout_repos', { skill: 'test-audit', sessionPrefix: 'ta', dryRun: 'maybe' }, { trust: 'public' })).status, 400);
  assert.equal((await svc.invokeAction!('fanout_repos', { skill: 'test-audit', sessionPrefix: 'ta', repo: 42 }, { trust: 'public' })).status, 400);

  // Single explicit repo (case-insensitive) bypasses maxActiveDays staleness and dispatches only that repo.
  const single = await svc.invokeAction!('fanout_repos', {
    skill: 'test-audit',
    sessionPrefix: 'ta',
    repo: 'Acme/Stale',
    maxActiveDays: 30,
  }, { trust: 'public' });
  assert.equal(single.ok, true);
  assert.deepEqual(single.data, { dispatched: ['acme/stale'], skipped: ['acme/active', 'acme/excluded', 'acme/has-pr'] });
  assert.equal(submitted.length, 1);
  assert.match(submitted[0]!, /acme%2Fstale/);

  // Comma-separated repo allow-list still respects excludeRepos and branchPrefix open-PR checks.
  submitted.length = 0;
  const multi = await svc.invokeAction!('fanout_repos', {
    skill: 'test-audit',
    sessionPrefix: 'ta',
    branchPrefix: 'quack/test-audit',
    repo: 'acme/active, acme/excluded, acme/has-pr',
    excludeRepos: 'acme/excluded',
  }, { trust: 'public' });
  assert.equal(multi.ok, true);
  assert.deepEqual(multi.data, { dispatched: ['acme/active'], skipped: ['acme/stale', 'acme/excluded', 'acme/has-pr'] });
  assert.equal(submitted.length, 1);

  // dryRun: true evaluates all filters (including open PRs) and makes zero submitToSession calls.
  submitted.length = 0;
  const dryBool = await svc.invokeAction!('fanout_repos', {
    skill: 'test-audit',
    sessionPrefix: 'ta',
    branchPrefix: 'quack/test-audit',
    excludeRepos: 'acme/excluded',
    maxActiveDays: 30,
    dryRun: true,
  }, { trust: 'public' });
  assert.equal(dryBool.ok, true);
  assert.equal(dryBool.status, 200);
  assert.match(dryBool.detail ?? '', /^dry run: would dispatch 1 repo\(s\), skip 3 \(acme\/active\)$/);
  assert.deepEqual(dryBool.data, { dryRun: true, dispatched: ['acme/active'], skipped: ['acme/stale', 'acme/excluded', 'acme/has-pr'] });
  assert.equal(submitted.length, 0);

  // dryRun: 'true' string combined with explicit repo filter also makes zero submitToSession calls.
  const dryStr = await svc.invokeAction!('fanout_repos', {
    skill: 'test-audit',
    sessionPrefix: 'ta',
    repo: 'acme/active, acme/stale',
    maxActiveDays: 30,
    dryRun: 'true',
  }, { trust: 'public' });
  assert.equal(dryStr.ok, true);
  assert.deepEqual(dryStr.data, { dryRun: true, dispatched: ['acme/active', 'acme/stale'], skipped: ['acme/excluded', 'acme/has-pr'] });
  assert.equal(submitted.length, 0);
});

test('open PR pagination follows Link rel="next" with a 5-page cap in GET /repos/:owner/:repo and fanout_repos', async () => {
  const pullCalls: string[] = [];
  const mkPull = (n: number, ref: string): StubPull => ({ number: n, title: `PR ${n}`, head: { ref }, html_url: `https://github.com/acme/r/pull/${n}` });
  const repos: InstalledRepo[] = [
    { fullName: 'acme/on-page-2', owner: 'acme', repo: 'on-page-2', defaultBranch: 'main', language: 'TS', archived: false, fork: false, private: false, pushedAt: '2026-05-03T00:00:00Z' },
    { fullName: 'acme/on-page-1', owner: 'acme', repo: 'on-page-1', defaultBranch: 'main', language: 'TS', archived: false, fork: false, private: false, pushedAt: '2026-05-03T00:00:00Z' },
    { fullName: 'acme/many', owner: 'acme', repo: 'many', defaultBranch: 'main', language: 'TS', archived: false, fork: false, private: false, pushedAt: '2026-05-03T00:00:00Z' },
  ];
  const app = fakeApp({
    repos,
    pullCalls,
    repoDetails: { 'acme/many': { default_branch: 'main', language: 'TS', archived: false } },
    openPullPages: {
      'acme/on-page-2': [[mkPull(1, 'feat/one')], [mkPull(2, 'quack/test-audit-2026-05-01')]],
      'acme/on-page-1': [[mkPull(3, 'quack/test-audit-2026-05-02')], [mkPull(4, 'feat/unfetched')]],
      'acme/many': Array.from({ length: 6 }, (_, i) => [mkPull(10 + i, `feat/p${i + 1}`)]),
    },
  });
  const submitted: string[] = [];
  const fetchStub = (async (url: string) => { submitted.push(url); return new Response('{}', { status: 202 }); }) as unknown as typeof fetch;
  const svc = createGithubService(app, { webhookSecret: 'sec', distributorUrl: 'http://dist', fetch: fetchStub, now: () => Date.parse('2026-05-03T08:00:00Z') });
  cleanups.push(() => svc.stop());

  // GET /repos/:owner/:repo collects openPulls across Link pages and stops at the 5-page cap.
  const detail = await appClient(svc).get('/repos/acme/many');
  assert.equal(detail.status, 200);
  const pulls = (detail.json as { openPulls: Array<{ number: number }> }).openPulls;
  assert.deepEqual(pulls.map((p) => p.number), [10, 11, 12, 13, 14]);
  assert.equal(pullCalls.filter((p) => p.startsWith('/repos/acme/many/pulls')).length, 5);

  // fanout_repos detects matching audit PR on page 2, stops early on page 1 match, and dispatches only acme/many.
  pullCalls.length = 0;
  const res = await svc.invokeAction!('fanout_repos', { skill: 'test-audit', sessionPrefix: 'test-audit', branchPrefix: 'quack/test-audit' }, { trust: 'public' });
  assert.equal(res.ok, true);
  assert.deepEqual(submitted, ['http://dist/sessions/test-audit%3Aacme%2Fmany/invocations?agent=quack&trust=public']);
  assert.equal(pullCalls.filter((p) => p.startsWith('/repos/acme/on-page-2/pulls')).length, 2);
  assert.equal(pullCalls.filter((p) => p.startsWith('/repos/acme/on-page-1/pulls')).length, 1);
});

test('list_repos and checkout_repo validate targets, open standalone PRs without Closes #0, and cleanly switch repositories', async () => {
  const { base } = await remotes({
    'AGENTS.md': '# Conventions\nComments stay at two lines.\n',
    '.gitignore': 'node_modules/\n',
    'app.ts': 'export const a = 1;\n',
  });
  const rootDir = fileURLToPath(base);
  const widgetsBare = join(rootDir, 'acme/widgets.git');
  // Create a second bare repository in the same gitBaseUrl root to verify switching repos wipes & reclones cleanly.
  const otherWork = await tmp();
  await writeFile(join(otherWork, 'other.txt'), 'hello other\n');
  sh(otherWork, 'init', '-q', '-b', 'main');
  sh(otherWork, 'add', '.');
  sh(otherWork, 'commit', '-qm', 'init other');
  sh(rootDir, 'init', '-q', '--bare', 'acme/other.git');
  sh(otherWork, 'push', '-q', join(rootDir, 'acme/other.git'), 'HEAD:refs/heads/main');

  const openedPrs: Array<Record<string, unknown>> = [];
  const issueComments: string[] = [];
  const activeRepos: InstalledRepo[] = [
    { fullName: 'acme/widgets', owner: 'acme', repo: 'widgets', defaultBranch: 'main', language: 'TypeScript', archived: false, fork: false, private: false, pushedAt: '2026-05-03T00:00:00Z' },
    { fullName: 'acme/other', owner: 'acme', repo: 'other', defaultBranch: 'main', language: 'Go', archived: false, fork: false, private: false, pushedAt: '2026-05-01T00:00:00Z' },
  ];
  const app: GithubApp = {
    slug: async () => 'quack-bot',
    tokenFor: async () => 'ghs_tok',
    credentialFor: async () => ({ token: 'ghs_tok', expiresAt: '2099-01-01T00:00:00Z' }),
    listInstallationRepos: async () => activeRepos,
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    asInstallation: async (owner, repo, method, path, body) => {
      if (method === 'GET' && path === '/repos/acme/archived') {
        return { status: 200, json: { default_branch: 'main', language: 'TS', archived: true }, link: '' };
      }
      if (method === 'GET' && (path === '/repos/acme/widgets' || path === '/repos/acme/other')) {
        return { status: 200, json: { default_branch: 'main', language: 'TypeScript', archived: false }, link: '' };
      }
      if (method === 'GET' && path.includes('/pulls?state=open')) {
        const list = repo === 'widgets'
          ? [{ number: 88, title: 'feat: unrelated', head: { ref: 'feat/unrelated' }, html_url: 'https://github.com/acme/widgets/pull/88' }]
          : [];
        return { status: 200, json: list, link: '' };
      }
      if (method === 'POST' && path === `/repos/${owner}/${repo}/pulls`) {
        openedPrs.push(body as Record<string, unknown>);
        return { status: 201, json: { number: 201, html_url: `https://github.com/${owner}/${repo}/pull/201` }, link: '' };
      }
      if (method === 'POST' && path.endsWith('/comments')) {
        issueComments.push(path);
        return { status: 201, json: { id: 1, html_url: 'https://github.com/acme/widgets/issues/0#issuecomment-1' }, link: '' };
      }
      return { status: 404, json: undefined, link: '' };
    },
  };

  const svc = createGithubService(app, { webhookSecret: 'sec', distributorUrl: 'http://dist', statesFile: join(await tmp(), 'states.json') });
  const srv = serveApp(svc).listen(0, '127.0.0.1');
  await new Promise<void>((r) => { srv.once('listening', () => r()); });
  cleanups.push(() => { srv.close(); svc.stop(); });
  const serviceUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  const seen: string[] = [];
  let workspace = '';
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  const steps: FauxResponseStep[] = [
    call('list_repos'),
    record(seen, () => call('checkout_repo', { repository: 'acme/archived', branch: 'quack/test-audit-2026-05-03' })),
    record(seen, () => call('checkout_repo', { repository: 'acme/widgets', branch: 'main' })),
    record(seen, () => call('checkout_repo', { repository: 'acme/widgets', branch: 'quack/../bad' })),
    record(seen, () => call('checkout_repo', { repository: 'acme/widgets', branch: 'quack/test-audit-2026-05-03', title: 'chore(test): weekly audit' })),
    async (c) => {
      seen.push(JSON.stringify(c.messages.at(-1)));
      // Dirty tracked file, untracked file, and node_modules in ./repo: re-checkout of the same repo must clean dirty/untracked state while preserving node_modules.
      const repoDir = join(workspace, 'repo');
      await writeFile(join(repoDir, 'app.ts'), 'export const dirty = true;\n');
      await writeFile(join(repoDir, 'leftover.tmp'), 'stale');
      await mkdir(join(repoDir, 'node_modules', 'kept-pkg'), { recursive: true });
      await writeFile(join(repoDir, 'node_modules', 'kept-pkg', 'index.js'), 'module.exports = 1;\n');
      return call('checkout_repo', { repository: 'acme/widgets', branch: 'quack/doc-audit-2026-05-03', title: 'docs: audit' });
    },
    async () => {
      const repoDir = join(workspace, 'repo');
      assert.equal(sh(repoDir, 'status', '--porcelain'), '');
      assert.equal(sh(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'quack/doc-audit-2026-05-03');
      assert.equal(existsSync(join(repoDir, 'leftover.tmp')), false);
      assert.equal(existsSync(join(repoDir, 'node_modules', 'kept-pkg', 'index.js')), true);
      // Switch to acme/other in the same session to verify ./repo is wiped and recloned cleanly.
      return call('checkout_repo', { repository: 'acme/other', branch: 'quack/test-audit-2026-05-03' });
    },
    async () => {
      assert.equal(sh(join(workspace, 'repo'), 'remote', 'get-url', 'origin'), `${base}/acme/other.git`);
      // Switch back to acme/widgets, commit a change, and deliver.
      return call('checkout_repo', { repository: 'acme/widgets', branch: 'quack/test-audit-2026-05-03', title: 'chore(test): weekly audit' });
    },
    async () => {
      const repoDir = join(workspace, 'repo');
      await writeFile(join(repoDir, 'app.ts'), 'export const a = 42;\n');
      sh(repoDir, 'commit', '-qam', 'chore(test): remove tautological test');
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, 'artifacts', 'pr.md'), '# chore(test): remove tautological test\n\nWhat: cleaned suite.\nWhy: weekly test audit.\nVerified: node app.ts.\n');
      return call('deliver');
    },
    record(seen, () => fauxAssistantMessage('Done.')),
  ];
  faux.setResponses(steps);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...githubSessionExtensions({ serviceUrl, serviceToken: 'svc', gitBaseUrl: base })] },
  });
  workspace = session.workspace;

  const run = session.submit('Audit acme/widgets', 'ra-1', true);
  const pending = await answerApproval(session, 'approve');
  assert.equal((pending.args as Record<string, string>).summary, 'Open a PR from quack/test-audit-2026-05-03 into main on acme/widgets: chore(test): remove tautological test');
  assert.equal((await run).status, 'done');

  assert.match(seen[0]!, /acme\/widgets.*TypeScript/);
  assert.match(seen[1]!, /archived/);
  assert.match(seen[2]!, /must not match base\/default branch/);
  assert.match(seen[3]!, /invalid branch name/);
  assert.match(seen[4]!, /Open pull requests \(1\):.*#88/);

  assert.equal(sh(widgetsBare, 'rev-parse', 'refs/heads/quack/test-audit-2026-05-03'), sh(join(workspace, 'repo'), 'rev-parse', 'HEAD'));
  assert.equal(openedPrs.length, 1);
  assert.doesNotMatch(String(openedPrs[0]!.body), /Closes #/);
  assert.deepEqual(issueComments, []);

  // Verify PullRequestDoc has empty linkedIssues and sealed github.pr omits issueNumber.
  const prDoc = await session.harness.snapshot(PullRequestDoc, session.root.id, BACKGROUND_CONTEXT);
  assert.deepEqual(prDoc?.pr?.linkedIssues, []);
  const artifacts = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
  const sealedPr = artifacts!.kinds[PR_KIND]!.versions[0]!;
  const prArtifact = parsePrArtifact(sealedPr.content);
  assert.equal(prArtifact?.issueNumber, undefined);
  assert.equal(prArtifact?.prNumber, 201);
  assert.equal(sealedPr.links?.some((l) => l.label === 'Opened' && l.url === 'https://github.com/acme/widgets/pull/201'), true);
  await session.close();
});

test('checkoutIssue preserves uncommitted edits and untracked files on re-checkout (cleanWorktree is opt-in to checkoutBranch)', async () => {
  const issue = {
    owner: 'acme', repo: 'widgets', number: 12, title: 'Keep local edits',
    body: 'Verify re-checkout does not wipe work.', author: 'dev', state: 'open', labels: [], baseRef: 'main',
  };
  const { session } = await openGithubSession({
    issue,
    responses: ({ repo }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        await writeFile(join(repo(), 'app.ts'), 'export const wip = 99;\n');
        await writeFile(join(repo(), 'notes.txt'), 'untracked wip\n');
        return call('checkout_task', { repository: 'acme/widgets', number: 12 });
      },
      async () => {
        assert.equal(await readFile(join(repo(), 'app.ts'), 'utf8'), 'export const wip = 99;\n');
        assert.equal(existsSync(join(repo(), 'notes.txt')), true);
        return fauxAssistantMessage('Kept uncommitted work.');
      },
    ],
  });
  try {
    assert.equal((await session.submit('Work on acme/widgets#12', 'issue-keep-wip', true)).status, 'done');
  } finally {
    await session.close();
  }
});

test('loadSkillsDir loads test-audit, doc-audit, code-hygiene, and dep-upgrade-adopt cleanly with valid frontmatter and real GitHub tools', () => {
  const skillsDir = fileURLToPath(new URL('../../../skills', import.meta.url));
  const skills = loadSkillsDir(skillsDir);
  const ghToolNames = new Set(
    githubSessionExtensions({ serviceUrl: 'http://127.0.0.1:1', serviceToken: 'tok' })
      .flatMap((e) => (e.tools ?? []).map((t) => t.name)),
  );
  const expectedTools: Record<string, string[]> = {
    'test-audit': ['list_repos', 'checkout_repo', 'checkout_task', 'deliver', 'subagent'],
    'doc-audit': ['list_repos', 'checkout_repo', 'checkout_task', 'deliver', 'subagent'],
    'code-hygiene': ['list_repos', 'checkout_repo', 'checkout_task', 'deliver', 'subagent'],
    'dep-upgrade-adopt': ['list_repos', 'checkout_repo', 'checkout_task', 'deliver', 'web_search', 'web_fetch', 'browser_fetch'],
  };
  for (const [skillName, tools] of Object.entries(expectedTools)) {
    const skill = skills.find((s) => s.name === skillName);
    assert.ok(skill, `expected skills/${skillName}/SKILL.md to load`);
    assert.ok(skill.description.length > 0, `expected skills/${skillName}/SKILL.md to have a description`);
    assert.deepEqual(skill.tools, tools);
    for (const toolName of ['list_repos', 'checkout_repo', 'checkout_task', 'deliver']) {
      assert.ok(ghToolNames.has(toolName), `expected github session extension to register ${toolName}`);
    }
  }
});
