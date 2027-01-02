import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSkillsDir, type DomainEvent } from '@quack/sdk';
import { NoInstallation, RateLimited, type GithubApp } from '../src/app.ts';
import { githubSessionExtensions, manifest } from '../src/index.ts';
import { createGithubService } from '../src/service.ts';
import { GITHUB_EMITS } from '../src/webhook-events.ts';

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

const HEAD_1 = '1'.repeat(40);
const HEAD_2 = '2'.repeat(40);
const HEAD_3 = '3'.repeat(40);
const BASE_OLD = 'a'.repeat(40);
const BASE_NEW = 'b'.repeat(40);

type MockPr = Record<string, unknown>;

function makeConflictHarness(opts: {
  defaultBranch?: string;
  repoPrivate?: boolean;
  repoStatus?: number;
  listPulls?: MockPr[];
  listPages?: Array<{ items: MockPr[]; nextPage?: number }>;
  details?: Record<number, MockPr[]>;
  throwOnList?: Error;
}) {
  const calls: Array<{ method: string; path: string }> = [];
  const emitted: DomainEvent[] = [];
  const sleeps: number[] = [];
  const detailAttempt = new Map<number, number>();
  const app: GithubApp = {
    slug: async () => 'quack-jason',
    tokenFor: async () => 'ghs_stub',
    listInstallationRepos: async () => [],
    credentialFor: async () => ({ token: 'ghs_stub', expiresAt: '2099-01-01T00:00:00Z' }),
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    asInstallation: async (_owner, _repo, method, path) => {
      calls.push({ method, path });
      if (method === 'GET' && /^\/repos\/[^/]+\/[^/]+$/.test(path)) {
        const status = opts.repoStatus ?? 200;
        return {
          status,
          json: status === 200 ? { default_branch: opts.defaultBranch ?? 'main', private: Boolean(opts.repoPrivate) } : undefined,
          link: '',
        };
      }
      if (method === 'GET' && /\/pulls\?/.test(path)) {
        if (opts.throwOnList) throw opts.throwOnList;
        if (opts.listPages) {
          const pageNum = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? '1');
          const entry = opts.listPages[pageNum - 1];
          const basePath = path.replace(/&page=\d+/, '');
          const link = entry?.nextPage ? `<https://api.github.com${basePath}&page=${entry.nextPage}>; rel="next"` : '';
          return { status: 200, json: entry?.items ?? [], link };
        }
        return { status: 200, json: opts.listPulls ?? [], link: '' };
      }
      const prMatch = /\/pulls\/(\d+)$/.exec(path);
      if (method === 'GET' && prMatch) {
        const num = Number(prMatch[1]);
        const seq = opts.details?.[num];
        if (!seq?.length) return { status: 404, json: undefined, link: '' };
        const idx = detailAttempt.get(num) ?? 0;
        detailAttempt.set(num, idx + 1);
        const item = seq[Math.min(idx, seq.length - 1)]!;
        return { status: 200, json: item, link: '' };
      }
      return { status: 404, json: undefined, link: '' };
    },
  };
  const svc = createGithubService(app, {
    webhookSecret: 'sec',
    distributorUrl: 'http://d',
    emit: (ev) => emitted.push(ev),
    sleep: async (ms) => { sleeps.push(ms); },
  });
  cleanups.push(() => svc.stop());
  return { svc, calls, emitted, sleeps };
}

const prItem = (num: number, extra: Record<string, unknown> = {}): MockPr => ({
  number: num,
  state: 'open',
  draft: false,
  title: `PR #${num}`,
  html_url: `https://github.com/acme/widgets/pull/${num}`,
  user: { login: 'quack-jason[bot]' },
  head: { sha: HEAD_1, ref: `feat/pr-${num}` },
  base: { ref: 'main', sha: BASE_OLD, repo: { private: false } },
  labels: [{ name: 'quack:review' }],
  mergeable: true,
  mergeable_state: 'clean',
  ...extra,
});

test('GITHUB_EMITS declares github.pr.mergeability_changed and manifest registers check_pr_mergeability', () => {
  assert.equal(GITHUB_EMITS.find((e) => e.type === 'github.pr.conflicting'), undefined);
  const entry = GITHUB_EMITS.find((e) => e.type === 'github.pr.mergeability_changed');
  assert.ok(entry, 'expected github.pr.mergeability_changed in GITHUB_EMITS');
  assert.deepEqual(entry.fields, [
    'owner', 'repo', 'fullRepo', 'number', 'state', 'draft', 'title', 'author',
    'headSha', 'headRef', 'baseRef', 'baseSha', 'mergeability', 'previousMergeability',
    'mergeable', 'mergeableState', 'checksConclusion', 'labels', 'url',
  ]);
  const action = manifest.triggerActions?.find((a) => a.name === 'check_pr_mergeability');
  assert.ok(action, 'expected check_pr_mergeability in manifest.triggerActions');
  for (const p of ['owner', 'repo', 'baseRef', 'baseSha', 'author', 'maxPrs']) {
    assert.ok(action.params?.includes(p), `expected param ${p} in check_pr_mergeability`);
  }
});

test('check_pr_mergeability (and check_pr_conflicts alias) validates params and rejects invalid inputs with 400', async () => {
  const { svc } = makeConflictHarness({});
  assert.equal((await svc.invokeAction!('check_pr_mergeability', { owner: '', repo: 'widgets' }, { trust: 'public' })).status, 400);
  assert.equal((await svc.invokeAction!('check_pr_conflicts', { owner: 'acme', repo: '../bad' }, { trust: 'public' })).status, 400);
  assert.equal((await svc.invokeAction!('check_pr_mergeability', { owner: 'acme', repo: 'widgets', maxPrs: 0 }, { trust: 'public' })).status, 400);
  assert.equal((await svc.invokeAction!('check_pr_mergeability', { owner: 'acme', repo: 'widgets', includeDrafts: 'maybe' }, { trust: 'public' })).status, 400);
  assert.equal((await svc.invokeAction!('check_pr_mergeability', { owner: 'acme', repo: 'widgets', author: 123 }, { trust: 'public' })).status, 400);
});

test('check_pr_mergeability filters drafts and authors, respects maxPrs, emits state transitions once, and skips unchanged PRs on repeat scans', async () => {
  const pr10 = prItem(10, { user: { login: 'Quack-Jason[bot]' }, head: { sha: HEAD_1, ref: 'quack/10' }, base: { ref: 'trunk', sha: BASE_OLD, repo: { private: true } }, mergeable: false, mergeable_state: 'dirty' });
  const pr11 = prItem(11, { user: { login: 'fagerbergj' }, draft: true, head: { sha: HEAD_2, ref: 'wip/11' }, mergeable: false, mergeable_state: 'dirty' });
  const pr12 = prItem(12, { user: { login: 'stranger' }, head: { sha: HEAD_3, ref: 'ext/12' }, mergeable: false, mergeable_state: 'dirty' });
  const pr13 = prItem(13, { user: { login: 'fagerbergj' }, head: { sha: HEAD_2, ref: 'feat/13' }, base: { ref: 'trunk', sha: BASE_OLD, repo: { private: true } }, mergeable: true, mergeable_state: 'clean' });
  const pr14 = prItem(14, { user: { login: 'fagerbergj' }, head: { sha: HEAD_3, ref: 'feat/14' }, base: { ref: 'trunk', sha: BASE_OLD, repo: { private: true } }, mergeable: false, mergeable_state: 'dirty' });

  const { svc, calls, emitted } = makeConflictHarness({
    defaultBranch: 'trunk',
    repoPrivate: true,
    listPulls: [pr10, pr11, pr12, pr13, pr14],
    details: { 10: [pr10], 11: [pr11], 12: [pr12], 13: [pr13], 14: [pr14] },
  });

  const res = await svc.invokeAction!(
    'check_pr_mergeability',
    { owner: 'acme', repo: 'widgets', baseSha: BASE_NEW, author: 'quack-jason[bot], FagerbergJ', maxPrs: 2 },
    { trust: 'private' },
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  // Draft (#11) and non-matching author (#12) skipped before fetching details; maxPrs=2 bounds to #10 and #13 (#14 skipped).
  assert.ok(calls.some((c) => c.path === '/repos/acme/widgets/pulls?state=open&base=trunk&per_page=30'));
  assert.deepEqual(
    calls.filter((c) => /\/pulls\/\d+$/.test(c.path)).map((c) => c.path),
    ['/repos/acme/widgets/pulls/10', '/repos/acme/widgets/pulls/13'],
  );
  assert.deepEqual(res.data, { checked: 2, conflicting: 1, changed: 2, emitted: 2, pending: 0 });
  assert.equal(emitted.length, 2);
  assert.deepEqual(emitted[0], {
    id: `github:mergeability:acme/widgets#10:${BASE_NEW}:${HEAD_1}:conflicting`,
    type: 'github.pr.mergeability_changed',
    trust: 'private',
    data: {
      owner: 'acme',
      repo: 'widgets',
      fullRepo: 'acme/widgets',
      isPrivate: true,
      number: 10,
      state: 'open',
      draft: false,
      title: 'PR #10',
      author: 'Quack-Jason[bot]',
      headSha: HEAD_1,
      headRef: 'quack/10',
      baseRef: 'trunk',
      baseSha: BASE_NEW,
      mergeability: 'conflicting',
      previousMergeability: '',
      mergeable: false,
      mergeableState: 'dirty',
      checksConclusion: '',
      labels: ['quack:review'],
      url: 'https://github.com/acme/widgets/pull/10',
    },
  });
  assert.deepEqual([emitted[1]!.data.number, emitted[1]!.data.mergeability], [13, 'ready']);

  // Repeat scan with identical state & baseSha emits nothing (deduped).
  const repeat = await svc.invokeAction!(
    'check_pr_conflicts',
    { owner: 'acme', repo: 'widgets', baseSha: BASE_NEW, author: 'quack-jason[bot], FagerbergJ', maxPrs: 2 },
    { trust: 'private' },
  );
  assert.deepEqual(repeat.data, { checked: 2, conflicting: 1, changed: 0, emitted: 0, pending: 0 });
  assert.equal(emitted.length, 2);

  // Another push to trunk (new baseSha) re-emits ONLY the conflicting PR, skipping unchanged clean #13.
  const baseNewer = 'c'.repeat(40);
  const nextPush = await svc.invokeAction!(
    'check_pr_mergeability',
    { owner: 'acme', repo: 'widgets', baseSha: baseNewer, author: 'quack-jason[bot], FagerbergJ', maxPrs: 2 },
    { trust: 'private' },
  );
  assert.deepEqual(nextPush.data, { checked: 2, conflicting: 1, changed: 1, emitted: 1, pending: 0 });
  assert.equal(emitted.length, 3);
  assert.deepEqual(
    [emitted[2]!.data.number, emitted[2]!.data.mergeability, emitted[2]!.data.previousMergeability, emitted[2]!.data.baseSha],
    [10, 'conflicting', 'conflicting', baseNewer],
  );
});

test('check_pr_mergeability retries when mergeable is null, emits once resolved dirty, and reports pending after bounded retries', async () => {
  const pendingThenDirty = [
    prItem(20, { head: { sha: HEAD_1, ref: 'feat/20' }, mergeable: null, mergeable_state: 'unknown' }),
    prItem(20, { head: { sha: HEAD_1, ref: 'feat/20' }, mergeable: false, mergeable_state: 'dirty' }),
  ];
  const alwaysPending = [
    prItem(21, { head: { sha: HEAD_2, ref: 'feat/21' }, mergeable: null, mergeable_state: 'unknown' }),
  ];

  const { svc, emitted, sleeps } = makeConflictHarness({
    listPulls: [pendingThenDirty[0]!, alwaysPending[0]!],
    details: { 20: pendingThenDirty, 21: alwaysPending },
  });

  const res = await svc.invokeAction!(
    'check_pr_mergeability',
    { owner: 'acme', repo: 'widgets', baseRef: 'refs/heads/main' },
    { trust: 'public' },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, { checked: 2, conflicting: 1, changed: 1, emitted: 1, pending: 1 });
  assert.ok(sleeps.length >= 2, `expected injected sleep calls on null mergeable, got ${sleeps.length}`);
  assert.equal(emitted.length, 1);
  // Falls back to pr.base.sha when baseSha param is omitted.
  assert.equal(emitted[0]!.id, `github:mergeability:acme/widgets#20:${BASE_OLD}:${HEAD_1}:conflicting`);
  assert.equal(emitted[0]!.trust, 'public');
});

test('check_pr_mergeability maps NoInstallation to 404 and RateLimited to 503', async () => {
  const noInst = makeConflictHarness({ throwOnList: new NoInstallation('not installed') });
  assert.equal((await noInst.svc.invokeAction!('check_pr_mergeability', { owner: 'acme', repo: 'widgets', baseRef: 'main' }, { trust: 'public' })).status, 404);

  const limited = makeConflictHarness({ throwOnList: new RateLimited(429, 30_000, 'rate limited') });
  assert.equal((await limited.svc.invokeAction!('check_pr_mergeability', { owner: 'acme', repo: 'widgets', baseRef: 'main' }, { trust: 'public' })).status, 503);
});

test('check_pr_mergeability supports includeDrafts, skips closed/missing PRs on detail fetch, and resolves null-to-clean retries cleanly', async () => {
  const draftDirty = prItem(30, { draft: true, head: { sha: HEAD_1, ref: 'wip/30' }, mergeable: false, mergeable_state: 'dirty' });
  const pendingThenClean = [
    prItem(31, { head: { sha: HEAD_2, ref: 'feat/31' }, mergeable: null, mergeable_state: 'unknown' }),
    prItem(31, { head: { sha: HEAD_2, ref: 'feat/31' }, mergeable: true, mergeable_state: 'clean' }),
  ];
  const closedMidway = prItem(32, { head: { sha: HEAD_3, ref: 'feat/32' }, state: 'open' });
  const vanishedMidway = prItem(33, { head: { sha: HEAD_3, ref: 'feat/33' }, state: 'open' });

  const { svc, emitted } = makeConflictHarness({
    listPulls: [draftDirty, pendingThenClean[0]!, closedMidway, vanishedMidway],
    details: {
      30: [draftDirty],
      31: pendingThenClean,
      32: [{ ...closedMidway, state: 'closed' }],
      // 33 omitted -> returns 404
    },
  });

  const res = await svc.invokeAction!(
    'check_pr_mergeability',
    { owner: 'acme', repo: 'widgets', baseRef: 'main', includeDrafts: 'true' },
    { trust: 'public' },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, { checked: 2, conflicting: 1, changed: 2, emitted: 2, pending: 0 });
  assert.equal(emitted.length, 2);
  assert.deepEqual([emitted[0]!.data.number, emitted[0]!.data.draft, emitted[0]!.data.mergeability], [30, true, 'conflicting']);
  assert.deepEqual([emitted[1]!.data.number, emitted[1]!.data.mergeability], [31, 'ready']);
});

test('check_pr_mergeability paginates past page 1 when page 1 has only drafts or other authors, stopping once maxPrs matches are collected', async () => {
  const page1Draft = prItem(40, { draft: true, user: { login: 'quack-jason[bot]' }, mergeable: false, mergeable_state: 'dirty' });
  const page1Other = prItem(41, { user: { login: 'someone-else' }, mergeable: false, mergeable_state: 'dirty' });
  const page2Match1 = prItem(42, { user: { login: 'quack-jason[bot]' }, head: { sha: HEAD_1, ref: 'quack/42' }, mergeable: false, mergeable_state: 'dirty' });
  const page2Match2 = prItem(43, { user: { login: 'quack-jason[bot]' }, head: { sha: HEAD_2, ref: 'quack/43' }, mergeable: true, mergeable_state: 'clean' });
  const page3Match = prItem(44, { user: { login: 'quack-jason[bot]' }, head: { sha: HEAD_3, ref: 'quack/44' }, mergeable: false, mergeable_state: 'dirty' });

  const { svc, calls, emitted } = makeConflictHarness({
    listPages: [
      { items: [page1Draft, page1Other], nextPage: 2 },
      { items: [page2Match1, page2Match2], nextPage: 3 },
      { items: [page3Match] },
    ],
    details: { 42: [page2Match1], 43: [page2Match2], 44: [page3Match] },
  });

  const res = await svc.invokeAction!(
    'check_pr_mergeability',
    { owner: 'acme', repo: 'widgets', baseRef: 'main', author: 'quack-jason[bot]', maxPrs: 2 },
    { trust: 'public' },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, { checked: 2, conflicting: 1, changed: 2, emitted: 2, pending: 0 });
  assert.deepEqual(
    calls.filter((c) => /\/pulls\?/.test(c.path)).map((c) => c.path),
    [
      '/repos/acme/widgets/pulls?state=open&base=main&per_page=30',
      '/repos/acme/widgets/pulls?state=open&base=main&per_page=30&page=2',
    ],
  );
  assert.equal(emitted.length, 2);
  assert.deepEqual(emitted.map((e) => [e.data.number, e.data.mergeability]), [[42, 'conflicting'], [43, 'ready']]);
});

test('loadSkillsDir loads resolve-conflicts cleanly with valid frontmatter and real GitHub tools', () => {
  const skillsDir = fileURLToPath(new URL('../../../skills', import.meta.url));
  const skills = loadSkillsDir(skillsDir);
  const skill = skills.find((s) => s.name === 'resolve-conflicts');
  assert.ok(skill, 'expected skills/resolve-conflicts/SKILL.md to load');
  assert.ok(skill.description.length > 0, 'expected resolve-conflicts description');
  assert.deepEqual(skill.tools, ['checkout_task', 'deliver']);

  const ghToolNames = new Set(
    githubSessionExtensions({ serviceUrl: 'http://127.0.0.1:1', serviceToken: 'tok' })
      .flatMap((e) => (e.tools ?? []).map((t) => t.name)),
  );
  for (const toolName of skill.tools) {
    assert.ok(ghToolNames.has(toolName), `expected github session extension to register ${toolName}`);
  }
});
