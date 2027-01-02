import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, test } from 'node:test';
import type { DomainEvent } from '@quack/sdk';
import { appClient } from '@quack/sdk/testing';
import type { GithubApp } from '../src/app.ts';
import { classifyMergeability } from '../src/mergeability.ts';
import { createGithubService } from '../src/service.ts';

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

const HEAD_1 = '1'.repeat(40);
const HEAD_2 = '2'.repeat(40);
const BASE_1 = 'a'.repeat(40);
const pubRepo = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', private: false };

test('classifyMergeability applies priority: conflicting > checks_failed > pending/unknown > blocked > ready', () => {
  // Conflicting always wins, even over failing/pending checks or draft.
  assert.equal(classifyMergeability({ mergeable: false, mergeable_state: 'dirty', draft: false }, 'failure'), 'conflicting');
  assert.equal(classifyMergeability({ mergeable: false, mergeable_state: 'clean', draft: true }, 'pending'), 'conflicting');
  assert.equal(classifyMergeability({ mergeable: null, mergeable_state: 'dirty', draft: false }, 'success'), 'conflicting');

  // Failing checks or unstable mergeable_state beat blocked, draft, and unknown mergeable.
  for (const c of ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']) {
    assert.equal(classifyMergeability({ mergeable: null, mergeable_state: 'unknown', draft: true }, c), 'checks_failed', c);
    assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'blocked', draft: false }, c), 'checks_failed', c);
  }
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'unstable', draft: false }), 'checks_failed');

  // Pending checks or unknown mergeability return undefined (no premature transition).
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'clean', draft: false }, 'pending'), undefined);
  assert.equal(classifyMergeability({ mergeable: null, mergeable_state: 'unknown', draft: false }, 'success'), undefined);
  assert.equal(classifyMergeability({ mergeable: null, mergeable_state: 'clean', draft: false }, 'success'), undefined);
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'unknown', draft: false }, 'success'), undefined);
  assert.equal(classifyMergeability({}, 'success'), undefined);
  assert.equal(classifyMergeability(undefined, 'success'), undefined);

  // Blocked states: draft, blocked, behind.
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'clean', draft: true }, 'success'), 'blocked');
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'blocked', draft: false }, 'success'), 'blocked');
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'behind', draft: false }, 'success'), 'blocked');
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'draft', draft: false }, 'success'), 'blocked');

  // Ready states: clean, has_hooks, or mergeable === true without blockers.
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'clean', draft: false }, 'success'), 'ready');
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'has_hooks', draft: false }, 'success'), 'ready');
  assert.equal(classifyMergeability({ mergeable: true, mergeable_state: '', draft: false }, 'success'), 'ready');
});

function makeWebhookHarness(initial: {
  pr?: Record<string, unknown>;
  checkRuns?: Array<{ name?: string; status?: string; conclusion?: string | null }>;
  checkRunsError?: Error;
}) {
  const secret = 'mergeability-secret';
  const sign = (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  const state = { ...initial };
  const emitted: DomainEvent[] = [];
  const calls: Array<{ method: string; path: string }> = [];
  const app: GithubApp = {
    slug: async () => 'quack-bot',
    tokenFor: async () => 'ghs_stub',
    listInstallationRepos: async () => [],
    credentialFor: async () => ({ token: 'ghs_stub', expiresAt: '2099-01-01T00:00:00Z' }),
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    asInstallation: async (_owner, _repo, method, path) => {
      calls.push({ method, path });
      if (/\/pulls\/\d+$/.test(path)) return { status: state.pr ? 200 : 404, json: state.pr, link: '' };
      if (/\/check-runs/.test(path)) {
        if (state.checkRunsError) throw state.checkRunsError;
        return { status: 200, json: { check_runs: state.checkRuns ?? [] }, link: '' };
      }
      return { status: 404, json: undefined, link: '' };
    },
  };
  const svc = createGithubService(app, { webhookSecret: secret, distributorUrl: 'http://d', emit: (ev) => emitted.push(ev) });
  cleanups.push(() => svc.stop());
  const api = appClient(svc);

  const postWebhook = (event: string, delivery: string, payload: Record<string, unknown>) => {
    const raw = JSON.stringify(payload);
    return api.post('/webhook', raw, { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': sign(raw) });
  };

  const postSuite = (delivery: string, conclusion: string, headSha = HEAD_1, number = 42) =>
    postWebhook('check_suite', delivery, {
      action: 'completed',
      repository: pubRepo,
      check_suite: {
        id: 100,
        status: 'completed',
        conclusion,
        head_sha: headSha,
        head_branch: 'feat/x',
        app: { slug: 'github-actions' },
        url: 'https://api.github.com/repos/acme/widgets/check-suites/100',
        pull_requests: [{ id: number, number }],
      },
    });

  return { state, emitted, calls, postSuite, postWebhook };
}

const samplePr = (extra: Record<string, unknown> = {}) => ({
  number: 42,
  state: 'open',
  draft: false,
  title: 'feat: unified mergeability',
  html_url: 'https://github.com/acme/widgets/pull/42',
  user: { login: 'jason' },
  head: { sha: HEAD_1, ref: 'feat/x' },
  base: { ref: 'main', sha: BASE_1, repo: { private: false } },
  labels: [{ name: 'quack:review' }],
  mergeable: true,
  mergeable_state: 'clean',
  ...extra,
});

test('check_suite webhook waits while other check runs are in_progress, emits ready once all pass, and deduplicates repeat suites', async () => {
  const h = makeWebhookHarness({
    pr: samplePr(),
    checkRuns: [
      { name: 'Lint', status: 'completed', conclusion: 'success' },
      { name: 'CI', status: 'in_progress', conclusion: null },
    ],
  });

  // Fast Lint passes while slow CI is still running: must NOT emit premature ready.
  assert.equal((await h.postSuite('cs-1', 'success')).status, 202);
  const mergeEvents = () => h.emitted.filter((e) => e.type === 'github.pr.mergeability_changed');
  assert.equal(h.emitted.filter((e) => e.type === 'github.pr.checks_completed').length, 1);
  assert.equal(mergeEvents().length, 0);

  // Now CI completes with success: emits ready ONCE.
  h.state.checkRuns = [
    { name: 'Lint', status: 'completed', conclusion: 'success' },
    { name: 'CI', status: 'completed', conclusion: 'success' },
  ];
  assert.equal((await h.postSuite('cs-2', 'success')).status, 202);
  assert.equal(mergeEvents().length, 1);
  assert.deepEqual(mergeEvents()[0], {
    id: `github:mergeability:acme/widgets#42:${BASE_1}:${HEAD_1}:ready`,
    type: 'github.pr.mergeability_changed',
    trust: 'public',
    data: {
      owner: 'acme',
      repo: 'widgets',
      fullRepo: 'acme/widgets',
      isPrivate: false,
      number: 42,
      state: 'open',
      draft: false,
      title: 'feat: unified mergeability',
      author: 'jason',
      headSha: HEAD_1,
      headRef: 'feat/x',
      baseRef: 'main',
      baseSha: BASE_1,
      mergeability: 'ready',
      previousMergeability: '',
      mergeable: true,
      mergeableState: 'clean',
      checksConclusion: 'success',
      labels: ['quack:review'],
      url: 'https://github.com/acme/widgets/pull/42',
    },
  });

  // Third passing check_suite on same headSha does NOT re-emit.
  assert.equal((await h.postSuite('cs-3', 'success')).status, 202);
  assert.equal(mergeEvents().length, 1);
});

test('check_suite webhook fast-fails without fetching check runs, emits blocked when mergeable_state is blocked, and re-emits on new headSha', async () => {
  const h = makeWebhookHarness({
    pr: samplePr({ mergeable: null, mergeable_state: 'unknown' }),
    checkRuns: [],
  });
  const mergeEvents = () => h.emitted.filter((e) => e.type === 'github.pr.mergeability_changed');

  // Failure conclusion fast-paths without calling /check-runs, even when mergeable is null.
  assert.equal((await h.postSuite('fail-1', 'failure', HEAD_1)).status, 202);
  assert.equal(h.calls.some((c) => c.path.includes('/check-runs')), false);
  assert.equal(mergeEvents().length, 1);
  assert.deepEqual(
    [mergeEvents()[0]!.data.mergeability, mergeEvents()[0]!.data.previousMergeability, mergeEvents()[0]!.data.checksConclusion],
    ['checks_failed', '', 'failure'],
  );

  // Repeat failure on same headSha is deduped.
  assert.equal((await h.postSuite('fail-2', 'timed_out', HEAD_1)).status, 202);
  assert.equal(mergeEvents().length, 1);

  // New commit HEAD_2 that fails again re-emits with previousMergeability='checks_failed'.
  h.state.pr = samplePr({ head: { sha: HEAD_2, ref: 'feat/x' }, mergeable: true, mergeable_state: 'blocked' });
  assert.equal((await h.postSuite('fail-3', 'failure', HEAD_2)).status, 202);
  assert.equal(mergeEvents().length, 2);
  assert.deepEqual(
    [mergeEvents()[1]!.data.mergeability, mergeEvents()[1]!.data.previousMergeability, mergeEvents()[1]!.data.headSha],
    ['checks_failed', 'checks_failed', HEAD_2],
  );

  // All checks pass on HEAD_2 while PR is blocked (e.g. awaiting approval) -> transitions to blocked.
  h.state.checkRuns = [{ name: 'CI', status: 'completed', conclusion: 'success' }];
  assert.equal((await h.postSuite('pass-4', 'success', HEAD_2)).status, 202);
  assert.equal(mergeEvents().length, 3);
  assert.deepEqual(
    [mergeEvents()[2]!.data.mergeability, mergeEvents()[2]!.data.previousMergeability],
    ['blocked', 'checks_failed'],
  );
});

test('check_suite webhook skips closed PRs, stale head SHAs, unknown mergeable on pass, and resets state on PR close', async () => {
  const h = makeWebhookHarness({
    pr: samplePr({ mergeable: null, mergeable_state: 'unknown' }),
    checkRuns: [{ name: 'CI', status: 'completed', conclusion: 'success' }],
  });
  const mergeEvents = () => h.emitted.filter((e) => e.type === 'github.pr.mergeability_changed');

  // Passing suite with mergeable === null skips emitting premature ready.
  assert.equal((await h.postSuite('s-1', 'success', HEAD_1)).status, 202);
  assert.equal(mergeEvents().length, 0);

  // Stale check_suite (for HEAD_1 when live PR is already on HEAD_2) is ignored for mergeability.
  h.state.pr = samplePr({ head: { sha: HEAD_2, ref: 'feat/x' }, mergeable: true, mergeable_state: 'clean' });
  assert.equal((await h.postSuite('s-2', 'failure', HEAD_1)).status, 202);
  assert.equal(mergeEvents().length, 0);

  // Closed PR never emits mergeability_changed.
  h.state.pr = samplePr({ head: { sha: HEAD_2, ref: 'feat/x' }, state: 'closed', mergeable: false, mergeable_state: 'dirty' });
  assert.equal((await h.postSuite('s-3', 'failure', HEAD_2)).status, 202);
  assert.equal(mergeEvents().length, 0);

  // Open PR emits ready, then pull_request closed resets mergeability so reopening emits fresh.
  h.state.pr = samplePr({ head: { sha: HEAD_2, ref: 'feat/x' }, mergeable: true, mergeable_state: 'clean' });
  assert.equal((await h.postSuite('s-4', 'success', HEAD_2)).status, 202);
  assert.equal(mergeEvents().length, 1);

  assert.equal((await h.postWebhook('pull_request', 'pr-close-1', {
    action: 'closed',
    repository: pubRepo,
    sender: { login: 'jason' },
    pull_request: { ...samplePr({ head: { sha: HEAD_2, ref: 'feat/x' } }), state: 'closed', merged: false, closed_at: '2026-12-12T00:00:00Z' },
  })).status, 200);

  assert.equal((await h.postSuite('s-5', 'success', HEAD_2)).status, 202);
  assert.equal(mergeEvents().length, 2);
  assert.equal(mergeEvents()[1]!.data.previousMergeability, '');
});

test('check_suite webhook prioritizes conflicting over failing CI, surfaces failed sibling check runs on passing suite, and degrades gracefully on check-run fetch errors', async () => {
  // Passing suite while a sibling check run already failed (even with another still in_progress) -> checks_failed.
  const h = makeWebhookHarness({
    pr: samplePr(),
    checkRuns: [
      { name: 'Lint', status: 'completed', conclusion: 'success' },
      { name: 'Unit', status: 'completed', conclusion: 'failure' },
      { name: 'E2E', status: 'in_progress', conclusion: null },
    ],
  });
  const mergeEvents = () => h.emitted.filter((e) => e.type === 'github.pr.mergeability_changed');
  assert.equal((await h.postSuite('sib-1', 'success', HEAD_1)).status, 202);
  assert.equal(mergeEvents().length, 1);
  assert.deepEqual([mergeEvents()[0]!.data.mergeability, mergeEvents()[0]!.data.checksConclusion], ['checks_failed', 'failure']);

  // Conflicting PR with failing CI emits conflicting (not checks_failed), preserving checksConclusion.
  h.state.pr = samplePr({ mergeable: false, mergeable_state: 'dirty' });
  assert.equal((await h.postSuite('conf-2', 'failure', HEAD_1)).status, 202);
  assert.equal(mergeEvents().length, 2);
  assert.deepEqual(
    [mergeEvents()[1]!.data.mergeability, mergeEvents()[1]!.data.previousMergeability, mergeEvents()[1]!.data.checksConclusion],
    ['conflicting', 'checks_failed', 'failure'],
  );

  // If allCheckRuns throws on a passing suite, webhook still returns 202 without emitting premature ready.
  h.state.pr = samplePr({ head: { sha: HEAD_2, ref: 'feat/x' } });
  h.state.checkRunsError = new Error('GitHub 502');
  assert.equal((await h.postSuite('err-3', 'success', HEAD_2)).status, 202);
  assert.equal(mergeEvents().length, 2);
});
