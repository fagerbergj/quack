import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { serveApp, type DomainEvent } from '@quack/sdk';
import type { GithubApp } from '../src/app.ts';
import { createGithubService } from '../src/service.ts';
import { webhookEventFor } from '../src/webhook-events.ts';

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups.reverse()) fn(); });

const pubRepo = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', private: false };
const privRepo = { owner: { login: 'acme' }, name: 'secret', full_name: 'acme/secret', private: true };

test('webhookEventFor translates GitHub webhooks into typed, trust-tagged domain events', () => {
  const issueEv = webhookEventFor('issues', {
    action: 'labeled',
    repository: pubRepo,
    label: { name: 'quack:implement' },
    sender: { login: 'jason' },
    issue: { number: 10, title: 'Add dark mode', body: 'Support dark theme', labels: [{ name: 'quack:implement' }], html_url: 'https://github.com/acme/widgets/issues/10' },
  }, 'del-1')!;
  assert.equal(issueEv.type, 'github.issue.labeled');
  assert.equal(issueEv.trust, 'public');
  assert.equal(issueEv.id, 'github:del-1');
  assert.equal(issueEv.data.fullRepo, 'acme/widgets');
  assert.equal(issueEv.data.label, 'quack:implement');

  // Private repository webhooks tag trust='private' and carry PR author and draft status.
  const privPr = webhookEventFor('pull_request', {
    action: 'labeled',
    repository: privRepo,
    label: { name: 'quack:review' },
    sender: { login: 'jason' },
    pull_request: { number: 5, title: 'Fix auth', body: '', draft: true, user: { login: 'dependabot[bot]' }, head: { sha: 'aaa', ref: 'feat' }, base: { ref: 'main' }, labels: [{ name: 'quack:review' }], html_url: 'https://github.com/acme/secret/pull/5' },
  }, 'del-2')!;
  assert.equal(privPr.type, 'github.pr.labeled');
  assert.equal(privPr.trust, 'private');
  assert.equal(privPr.data.author, 'dependabot[bot]');
  assert.equal(privPr.data.draft, true);

  // Self-authored bot reviews posted as COMMENT with Verdict prefix normalize to changes_requested / approved.
  const selfReq = webhookEventFor('pull_request_review', {
    action: 'submitted',
    repository: pubRepo,
    pull_request: { number: 42, title: 'Dark mode', head: { sha: 'bbb' }, html_url: 'https://github.com/acme/widgets/pull/42' },
    review: { id: 9, state: 'commented', commit_id: 'bbb', user: { login: 'quack-jason[bot]' }, body: '**Verdict: request changes.** GitHub does not take this verdict...\n\nFix edge case.' },
  }, 'del-3')!;
  assert.equal(selfReq.type, 'github.pr.review_submitted');
  assert.equal(selfReq.data.state, 'changes_requested');

  const selfApprove = webhookEventFor('pull_request_review', {
    action: 'submitted',
    repository: pubRepo,
    pull_request: { number: 42, title: 'Dark mode', head: { sha: 'ccc' }, html_url: 'https://github.com/acme/widgets/pull/42' },
    review: { id: 10, state: 'commented', commit_id: 'ccc', user: { login: 'quack-jason[bot]' }, body: '**Verdict: approve.** LGTM.' },
  }, 'del-4')!;
  assert.equal(selfApprove.data.state, 'approved');

  // Issue comments parse slash command and author trust.
  const commentEv = webhookEventFor('issue_comment', {
    action: 'created',
    repository: pubRepo,
    issue: { number: 42, title: 'Dark mode', pull_request: {}, html_url: 'https://github.com/acme/widgets/pull/42' },
    comment: { body: '/fix tighten regex', author_association: 'OWNER', user: { login: 'jason' } },
  }, 'del-5')!;
  assert.equal(commentEv.type, 'github.issue_comment');
  assert.equal(commentEv.data.isPr, true);
  assert.equal(commentEv.data.trusted, true);
  assert.equal(commentEv.data.command, '/fix');
  assert.equal(commentEv.data.instruction, 'tighten regex');

  // PR issue-labeled events and missing delivery IDs are ignored to preserve deterministic idempotency.
  assert.equal(webhookEventFor('issues', { action: 'labeled', repository: pubRepo, label: { name: 'x' }, issue: { number: 1, pull_request: {} } }, 'del-6'), undefined);
  assert.equal(webhookEventFor('issues', { action: 'labeled', repository: pubRepo, label: { name: 'x' }, issue: { number: 1 } }, ''), undefined);
});

test('webhookEventFor translates completed check_suite webhooks into github.pr.checks_completed events', () => {
  const suitePayload = (repo: typeof pubRepo, action: string, cs: Record<string, unknown> = {}) => ({
    action,
    repository: repo,
    check_suite: {
      id: 30244150136, status: 'completed', conclusion: 'failure', head_sha: 'sha2', head_branch: 'quack/10-add-ttl',
      app: { slug: 'github-actions' },
      url: 'https://api.github.com/repos/acme/widgets/check-suites/30244150136',
      pull_requests: [{ id: 1, number: 42 }],
      ...cs,
    },
  });

  const pub = webhookEventFor('check_suite', suitePayload(pubRepo, 'completed'), 'del-cs-1')!;
  assert.equal(pub.type, 'github.pr.checks_completed');
  assert.equal(pub.trust, 'public');
  assert.equal(pub.id, 'github:del-cs-1');
  assert.equal(pub.data.fullRepo, 'acme/widgets');
  assert.equal(pub.data.number, 42);
  assert.equal(pub.data.headSha, 'sha2');
  assert.equal(pub.data.headBranch, 'quack/10-add-ttl');
  assert.equal(pub.data.conclusion, 'failure');
  assert.equal(pub.data.status, 'completed');
  assert.equal(pub.data.appSlug, 'github-actions');
  assert.equal(pub.data.checkSuiteId, 30244150136);
  assert.equal(pub.data.url, 'https://api.github.com/repos/acme/widgets/check-suites/30244150136');

  // Private repos tag trust='private' and conclusions normalize to lowercase.
  const priv = webhookEventFor('check_suite', suitePayload(privRepo, 'completed', { conclusion: 'SUCCESS' }), 'del-cs-2')!;
  assert.equal(priv.trust, 'private');
  assert.equal(priv.data.conclusion, 'success');

  // The suite URL falls back to the PR link when the payload carries none.
  const noUrl = webhookEventFor('check_suite', suitePayload(pubRepo, 'completed', { url: undefined }), 'del-cs-3')!;
  assert.equal(noUrl.data.url, 'https://github.com/acme/widgets/pull/42');

  // Non-completed actions and suites without an open PR (branch pushes) are ignored.
  assert.equal(webhookEventFor('check_suite', suitePayload(pubRepo, 'requested'), 'del-cs-4'), undefined);
  assert.equal(webhookEventFor('check_suite', suitePayload(pubRepo, 'rerequested'), 'del-cs-5'), undefined);
  assert.equal(webhookEventFor('check_suite', suitePayload(pubRepo, 'completed', { pull_requests: [] }), 'del-cs-6'), undefined);
  assert.equal(webhookEventFor('check_suite', suitePayload(pubRepo, 'completed', { pull_requests: undefined }), 'del-cs-7'), undefined);

  // The first PR entry with a numeric number wins over entries without one.
  const mixed = webhookEventFor('check_suite', suitePayload(pubRepo, 'completed', { pull_requests: [{ number: 'draft' }, { number: 7 }] }), 'del-cs-8')!;
  assert.equal(mixed.data.number, 7);
});

test('webhook enriches github.pr.checks_completed with PR metadata and degrades gracefully on GitHub errors', async () => {
  const secret = 'cs-enrich-secret';
  const sign = (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  const emitted: DomainEvent[] = [];
  const prs: Record<number, Record<string, unknown>> = {
    50: {
      number: 50, state: 'open', draft: false, title: 'build(deps): bump vitest',
      user: { login: 'dependabot[bot]' }, base: { ref: 'main' },
      labels: [{ name: 'dependencies' }], html_url: 'https://github.com/acme/widgets/pull/50',
    },
    51: {
      number: 51, state: 'open', draft: false, title: 'feat: cache',
      user: { login: 'jason' }, base: { ref: 'main' },
      labels: [], html_url: 'https://github.com/acme/widgets/pull/51',
    },
  };
  const app: GithubApp = {
    slug: async () => 'quack-bot',
    tokenFor: async () => 'ghs_stub',
    credentialFor: async () => ({ token: 'ghs_stub', expiresAt: '2099-01-01T00:00:00Z' }),
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    asInstallation: async (_owner, _repo, _method, path) => {
      const m = /\/pulls\/(\d+)$/.exec(path);
      const n = m ? Number(m[1]) : 0;
      if (n === 52) throw new Error('GitHub 502');
      return { status: 200, json: prs[n] ?? {}, link: '' };
    },
  };
  const svc = createGithubService(app, {
    webhookSecret: secret,
    distributorUrl: 'http://distributor',
    label: 'quack:review',
    agent: 'quack',
    webhookRouting: 'events',
    emit: (ev) => emitted.push(ev),
  });
  cleanups.push(() => { void svc.stop(); });
  const srv = serveApp(svc).listen(0, '127.0.0.1');
  await new Promise<void>((r) => { srv.once('listening', () => r()); });
  cleanups.push(() => srv.close());
  const webhookUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/webhook`;

  const postSuite = async (delivery: string, prNumber: number, conclusion: string) => {
    const raw = JSON.stringify({
      action: 'completed',
      repository: pubRepo,
      check_suite: {
        id: prNumber, status: 'completed', conclusion, head_sha: `sha-${prNumber}`, head_branch: 'dependabot/npm/vitest',
        app: { slug: 'github-actions' }, url: `https://api.github.com/repos/acme/widgets/check-suites/${prNumber}`,
        pull_requests: [{ id: prNumber, number: prNumber }],
      },
    });
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'x-github-event': 'check_suite', 'x-github-delivery': delivery, 'x-hub-signature-256': sign(raw) },
      body: raw,
    });
    return res.status;
  };

  assert.equal(await postSuite('enr-1', 50, 'success'), 202);
  assert.equal(await postSuite('enr-2', 51, 'failure'), 202);
  assert.equal(await postSuite('enr-3', 52, 'failure'), 202);
  assert.equal(emitted.length, 3);

  assert.deepEqual(emitted[0]!.data, {
    owner: 'acme', repo: 'widgets', fullRepo: 'acme/widgets', isPrivate: false,
    number: 50, headSha: 'sha-50', headBranch: 'dependabot/npm/vitest',
    conclusion: 'success', status: 'completed', appSlug: 'github-actions', checkSuiteId: 50,
    author: 'dependabot[bot]', isDependabot: true, state: 'open', draft: false,
    title: 'build(deps): bump vitest', baseRef: 'main', labels: ['dependencies'],
    url: 'https://github.com/acme/widgets/pull/50',
  });
  assert.equal(emitted[1]!.data.author, 'jason');
  assert.equal(emitted[1]!.data.isDependabot, false);
  // Upstream failure leaves author/isDependabot unset so Dependabot triggers fail closed without dropping the event.
  assert.equal(emitted[2]!.data.author, undefined);
  assert.equal(emitted[2]!.data.isDependabot, undefined);
  assert.equal(emitted[2]!.data.url, 'https://api.github.com/repos/acme/widgets/check-suites/52');
});
