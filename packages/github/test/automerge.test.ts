import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { DomainEvent } from '@quack/sdk';
import { GithubError, type GithubApp } from '../src/app.ts';
import { createGithubService } from '../src/service.ts';
import type { AutoMergeSettings } from '../src/settings.ts';

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups.reverse()) fn(); });

const SHA = 'a'.repeat(40);
const BASE_SHA = '1'.repeat(40);

type FakeGithubState = {
  pr?: Record<string, unknown>;
  reviews?: Array<Record<string, unknown>>;
  checkRuns?: Array<Record<string, unknown>>;
  commitStatus?: { state: string; statuses: Array<Record<string, unknown>> };
  mergeStatus?: number;
  mergeMessage?: string;
  mergeThrow?: Error;
};

function makeHarness(state: FakeGithubState, autoMerge?: AutoMergeSettings, opts?: { emit?: (ev: DomainEvent) => void }) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const app: GithubApp = {
    slug: async () => 'quack-jason',
    tokenFor: async () => 'ghs_stub',
    listInstallationRepos: async () => [],
    credentialFor: async () => ({ token: 'ghs_stub', expiresAt: '2099-01-01T00:00:00Z' }),
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    asInstallation: async (_owner, _repo, method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'GET' && /\/pulls\/\d+$/.test(path)) return { status: state.pr ? 200 : 404, json: state.pr, link: '' };
      if (method === 'GET' && /\/pulls\/\d+\/reviews/.test(path)) {
        const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? '1');
        const all = state.reviews ?? [];
        return { status: 200, json: all.slice((page - 1) * 100, page * 100), link: '' };
      }
      if (method === 'GET' && /\/check-runs/.test(path)) {
        const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? '1');
        const all = state.checkRuns ?? [];
        return { status: 200, json: { check_runs: all.slice((page - 1) * 100, page * 100) }, link: '' };
      }
      if (method === 'GET' && path.endsWith('/status')) return { status: 200, json: state.commitStatus ?? { state: 'pending', statuses: [] }, link: '' };
      if (method === 'PUT' && /\/pulls\/\d+\/merge$/.test(path)) {
        if (state.mergeThrow) throw state.mergeThrow;
        const status = state.mergeStatus ?? 200;
        return { status, json: status === 200 ? { merged: true, sha: SHA } : { message: state.mergeMessage ?? 'not mergeable' }, link: '' };
      }
      if (method === 'DELETE' && /\/git\/refs\/heads\//.test(path)) return { status: 204, json: undefined, link: '' };
      return { status: 404, json: undefined, link: '' };
    },
  };
  const svc = createGithubService(app, { webhookSecret: 'sec', distributorUrl: 'http://d', autoMerge, emit: opts?.emit });
  cleanups.push(() => svc.stop());
  return { svc, calls };
}

const basePr = {
  number: 50,
  state: 'open',
  draft: false,
  title: 'build(deps): bump zod',
  html_url: 'https://github.com/acme/widgets/pull/50',
  labels: [{ name: 'dependencies' }],
  user: { login: 'dependabot[bot]' },
  head: { sha: SHA, ref: 'dependabot/npm/zod', repo: { full_name: 'acme/widgets' } },
  base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'acme/widgets', private: false } },
};

const greenState = (): FakeGithubState => ({
  pr: { ...basePr },
  reviews: [{ id: 1, user: { login: 'quack-jason[bot]' }, state: 'APPROVED', commit_id: SHA, submitted_at: '2026-12-12T00:00:01Z' }],
  checkRuns: [{ name: 'check', status: 'completed', conclusion: 'success' }],
  commitStatus: { state: 'pending', statuses: [] },
});

const defaultPolicy: AutoMergeSettings = { authors: ['dependabot[bot]'], methods: ['squash'], deleteBranch: true };
const mergeParams = { owner: 'acme', repo: 'widgets', number: '50', headSha: SHA, method: 'squash' };

test('merge_pull_request succeeds when policy, PR state, CI checks, and app approval all hold', async () => {
  const { svc, calls } = makeHarness(greenState(), defaultPolicy);
  const res = await svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  const mergeCall = calls.find((c) => c.method === 'PUT' && c.path.endsWith('/merge'));
  assert.deepEqual(mergeCall?.body, { sha: SHA, merge_method: 'squash' });
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path.includes('dependabot%2Fnpm%2Fzod')));
  svc.stop();
});

test('merge_pull_request fails closed when autoMerge is disabled, author or repo is disallowed, or method is disallowed', async () => {
  const disabled = makeHarness(greenState(), undefined);
  assert.equal((await disabled.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 403);
  disabled.svc.stop();

  const humanPr = makeHarness({ ...greenState(), pr: { ...basePr, user: { login: 'jason' } } }, defaultPolicy);
  assert.equal((await humanPr.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 403);
  assert.equal(humanPr.calls.some((c) => c.method === 'PUT'), false);
  humanPr.svc.stop();

  const wrongRepo = makeHarness(greenState(), { ...defaultPolicy, repos: ['other/repo'] });
  assert.equal((await wrongRepo.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 403);
  wrongRepo.svc.stop();

  const badMethod = makeHarness(greenState(), defaultPolicy);
  assert.equal((await badMethod.svc.invokeAction!('merge_pull_request', { ...mergeParams, method: 'rebase' }, { trust: 'public' })).status, 403);
  badMethod.svc.stop();
});

test('merge_pull_request refuses stale head, draft/closed PR, failing or missing checks, missing app approval, or human request_changes', async () => {
  const stale = makeHarness({ ...greenState(), pr: { ...basePr, head: { ...basePr.head, sha: 'b'.repeat(40) } } }, defaultPolicy);
  assert.equal((await stale.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);
  stale.svc.stop();

  const draft = makeHarness({ ...greenState(), pr: { ...basePr, draft: true } }, defaultPolicy);
  assert.equal((await draft.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);
  draft.svc.stop();

  const failingChecks = makeHarness({ ...greenState(), checkRuns: [{ name: 'check', status: 'completed', conclusion: 'failure' }] }, defaultPolicy);
  assert.equal((await failingChecks.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);
  failingChecks.svc.stop();

  const noChecks = makeHarness({ ...greenState(), checkRuns: [] }, defaultPolicy);
  assert.equal((await noChecks.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);
  noChecks.svc.stop();

  const noApproval = makeHarness({ ...greenState(), reviews: [] }, defaultPolicy);
  assert.equal((await noApproval.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 403);
  noApproval.svc.stop();

  const humanBlocked = makeHarness({
    ...greenState(),
    reviews: [
      { id: 1, user: { login: 'quack-jason[bot]' }, state: 'APPROVED', commit_id: SHA, submitted_at: '2026-12-12T00:00:01Z' },
      { id: 2, user: { login: 'jason' }, state: 'CHANGES_REQUESTED', commit_id: SHA, submitted_at: '2026-12-12T00:01:00Z' },
    ],
  }, defaultPolicy);
  assert.equal((await humanBlocked.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);
  humanBlocked.svc.stop();
});

test('merge_pull_request paginates reviews and check runs past page 1 and rejects non-integer PR numbers', async () => {
  const fillerReviews = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { login: `bot${i}` }, state: 'COMMENTED', commit_id: SHA }));
  const pagedBlocker = makeHarness({
    ...greenState(),
    reviews: [
      ...fillerReviews,
      { id: 101, user: { login: 'quack-jason[bot]' }, state: 'APPROVED', commit_id: SHA },
      { id: 102, user: { login: 'jason' }, state: 'CHANGES_REQUESTED', commit_id: SHA },
    ],
  }, defaultPolicy);
  assert.equal((await pagedBlocker.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);

  const passing100 = Array.from({ length: 100 }, (_, i) => ({ name: `ok-${i}`, status: 'completed', conclusion: 'success' }));
  const pagedFailure = makeHarness({
    ...greenState(),
    checkRuns: [...passing100, { name: 'late-fail', status: 'completed', conclusion: 'failure' }],
  }, defaultPolicy);
  assert.equal((await pagedFailure.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);

  const badNum = makeHarness(greenState(), defaultPolicy);
  assert.equal((await badNum.svc.invokeAction!('merge_pull_request', { ...mergeParams, number: true }, { trust: 'public' })).status, 400);
});

test('merge_pull_request emits deduplicated github.pr.mergeability_changed (conflicting) when PR is dirty or PUT merge fails with conflict 405/409', async () => {
  const dirtyEvents: DomainEvent[] = [];
  const dirty = makeHarness(
    { ...greenState(), pr: { ...basePr, mergeable: false, mergeable_state: 'dirty' } },
    defaultPolicy,
    { emit: (ev) => dirtyEvents.push(ev) },
  );
  const dirtyRes = await dirty.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' });
  assert.equal(dirtyRes.ok, false);
  assert.equal(dirtyRes.status, 409);
  assert.equal(dirty.calls.some((c) => c.method === 'PUT'), false);
  assert.equal(dirtyEvents.length, 1);
  assert.deepEqual(
    [
      dirtyEvents[0]!.type,
      dirtyEvents[0]!.id,
      dirtyEvents[0]!.trust,
      dirtyEvents[0]!.data.number,
      dirtyEvents[0]!.data.headSha,
      dirtyEvents[0]!.data.baseSha,
      dirtyEvents[0]!.data.mergeability,
      dirtyEvents[0]!.data.previousMergeability,
    ],
    ['github.pr.mergeability_changed', `github:mergeability:acme/widgets#50:${BASE_SHA}:${SHA}:conflicting`, 'public', 50, SHA, BASE_SHA, 'conflicting', ''],
  );
  // Repeating merge_pull_request on the same dirty PR does NOT re-emit a duplicate event.
  assert.equal((await dirty.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);
  assert.equal(dirtyEvents.length, 1);

  const status405Events: DomainEvent[] = [];
  const status405 = makeHarness(
    { ...greenState(), mergeStatus: 405, mergeMessage: 'Pull Request is not mergeable' },
    defaultPolicy,
    { emit: (ev) => status405Events.push(ev) },
  );
  assert.equal((await status405.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 405);
  assert.equal(status405Events.length, 1);
  assert.deepEqual([status405Events[0]!.type, status405Events[0]!.data.mergeability], ['github.pr.mergeability_changed', 'conflicting']);

  const thrown405Events: DomainEvent[] = [];
  const thrown405 = makeHarness(
    { ...greenState(), mergeThrow: new GithubError(405, 'github PUT /repos/acme/widgets/pulls/50/merge: 405 {"message":"Pull Request is not mergeable"}') },
    defaultPolicy,
    { emit: (ev) => thrown405Events.push(ev) },
  );
  assert.equal((await thrown405.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 405);
  assert.equal(thrown405Events.length, 1);
  assert.equal(thrown405Events[0]!.data.mergeability, 'conflicting');

  const thrown409ConflictEvents: DomainEvent[] = [];
  const thrown409Conflict = makeHarness(
    { ...greenState(), mergeThrow: new GithubError(409, 'github PUT /repos/acme/widgets/pulls/50/merge: 409 {"message":"Merge conflict"}') },
    defaultPolicy,
    { emit: (ev) => thrown409ConflictEvents.push(ev) },
  );
  assert.equal((await thrown409Conflict.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);
  assert.equal(thrown409ConflictEvents.length, 1);
  assert.equal(thrown409ConflictEvents[0]!.data.mergeability, 'conflicting');

  const headModifiedEvents: DomainEvent[] = [];
  const headModified = makeHarness(
    { ...greenState(), mergeThrow: new GithubError(409, 'github PUT /repos/acme/widgets/pulls/50/merge: 409 {"message":"Head branch was modified. Review and try the merge again."}') },
    defaultPolicy,
    { emit: (ev) => headModifiedEvents.push(ev) },
  );
  assert.equal((await headModified.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 409);
  assert.equal(headModifiedEvents.length, 0);

  // Dirty PR with failing CI and missing approval still emits github.pr.mergeability_changed (conflicting) after eligibility passes.
  const dirtyRedCiEvents: DomainEvent[] = [];
  const dirtyRedCi = makeHarness(
    {
      pr: { ...basePr, mergeable: false, mergeable_state: 'dirty' },
      reviews: [],
      checkRuns: [{ name: 'check', status: 'completed', conclusion: 'failure' }],
    },
    defaultPolicy,
    { emit: (ev) => dirtyRedCiEvents.push(ev) },
  );
  const dirtyRedCiRes = await dirtyRedCi.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' });
  assert.equal(dirtyRedCiRes.status, 409);
  assert.equal(dirtyRedCiEvents.length, 1);
  assert.deepEqual([dirtyRedCiEvents[0]!.type, dirtyRedCiEvents[0]!.data.mergeability], ['github.pr.mergeability_changed', 'conflicting']);
  assert.equal(dirtyRedCi.calls.some((c) => c.path.includes('/reviews') || c.path.includes('/check-runs')), false);

  // Ineligible dirty PR (disallowed author or draft) must NOT emit github.pr.mergeability_changed.
  const dirtyIneligibleEvents: DomainEvent[] = [];
  const dirtyIneligible = makeHarness(
    { ...greenState(), pr: { ...basePr, user: { login: 'stranger' }, mergeable: false, mergeable_state: 'dirty' } },
    defaultPolicy,
    { emit: (ev) => dirtyIneligibleEvents.push(ev) },
  );
  assert.equal((await dirtyIneligible.svc.invokeAction!('merge_pull_request', mergeParams, { trust: 'public' })).status, 403);
  assert.equal(dirtyIneligibleEvents.length, 0);
});
