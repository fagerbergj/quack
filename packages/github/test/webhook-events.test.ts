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
    emit: (ev) => emitted.push(ev),
  });
  cleanups.push(() => { svc.stop(); });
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
    author: 'dependabot[bot]', state: 'open', draft: false,
    title: 'build(deps): bump vitest', baseRef: 'main', labels: ['dependencies'],
    url: 'https://github.com/acme/widgets/pull/50',
  });
  assert.equal(emitted[1]!.data.author, 'jason');
  // Upstream failure leaves PR author unset so author-filtered triggers fail closed without dropping the event.
  assert.equal(emitted[2]!.data.author, undefined);
  assert.equal(emitted[2]!.data.url, 'https://api.github.com/repos/acme/widgets/check-suites/52');
});

test('webhookEventFor emits all standard GitHub hooks and enriches review_submitted with PR metadata', () => {
  const basePr = {
    number: 77, state: 'open', draft: false, merged: false, title: 'Bump zod', body: 'Updates zod',
    user: { login: 'dependabot[bot]' }, head: { sha: 'd'.repeat(40), ref: 'dependabot/npm/zod' }, base: { ref: 'main' },
    labels: [{ name: 'dependencies' }], html_url: 'https://github.com/acme/widgets/pull/77',
  };

  assert.equal(webhookEventFor('pull_request', { action: 'opened', repository: pubRepo, sender: { login: 'dependabot[bot]' }, pull_request: basePr }, 'h-1')?.type, 'github.pr.opened');
  assert.equal(webhookEventFor('pull_request', { action: 'reopened', repository: pubRepo, sender: { login: 'jason' }, pull_request: basePr }, 'h-2')?.type, 'github.pr.reopened');
  const closed = webhookEventFor('pull_request', { action: 'closed', repository: pubRepo, sender: { login: 'jason' }, pull_request: { ...basePr, state: 'closed', merged: true } }, 'h-3')!;
  assert.equal(closed.type, 'github.pr.closed');
  assert.equal(closed.data.merged, true);
  assert.equal(webhookEventFor('pull_request', { action: 'ready_for_review', repository: pubRepo, sender: { login: 'jason' }, pull_request: basePr }, 'h-4')?.type, 'github.pr.ready_for_review');

  // pull_request_review submitted carries prAuthor, prState, draft, baseRef, headRef, and labels for auto-merge rules.
  const rev = webhookEventFor('pull_request_review', {
    action: 'submitted', repository: pubRepo, pull_request: basePr,
    review: { id: 99, state: 'approved', commit_id: 'd'.repeat(40), user: { login: 'quack-jason[bot]' }, body: 'Approve.' },
  }, 'h-5')!;
  assert.equal(rev.type, 'github.pr.review_submitted');
  assert.equal(rev.data.prAuthor, 'dependabot[bot]');
  assert.equal(rev.data.prState, 'open');
  assert.equal(rev.data.draft, false);
  assert.equal(rev.data.baseRef, 'main');
  assert.equal(rev.data.headRef, 'dependabot/npm/zod');
  assert.deepEqual(rev.data.labels, ['dependencies']);

  // Inline review comment replies emit github.pr.review_comment with path, line, inReplyToId, and slash commands.
  const rc = webhookEventFor('pull_request_review_comment', {
    action: 'created', repository: pubRepo, pull_request: basePr,
    comment: { id: 500, in_reply_to_id: 400, path: 'src/a.ts', line: 12, body: '/fix handle null', author_association: 'OWNER', user: { login: 'jason' }, html_url: 'https://github.com/acme/widgets/pull/77#discussion_r500' },
  }, 'h-6')!;
  assert.equal(rc.type, 'github.pr.review_comment');
  assert.equal(rc.data.path, 'src/a.ts');
  assert.equal(rc.data.line, 12);
  assert.equal(rc.data.inReplyToId, 400);
  assert.equal(rc.data.command, '/fix');
  assert.equal(rc.data.instruction, 'handle null');
  assert.equal(rc.data.trusted, true);

  // Issue opened/reopened/closed, branch pushes, and published releases all emit typed domain events.
  const issue = { number: 12, state: 'open', title: 'Bug', body: 'Details', user: { login: 'jason' }, labels: [], html_url: 'https://github.com/acme/widgets/issues/12' };
  assert.equal(webhookEventFor('issues', { action: 'opened', repository: pubRepo, sender: { login: 'jason' }, issue }, 'h-7')?.type, 'github.issue.opened');
  assert.equal(webhookEventFor('issues', { action: 'reopened', repository: pubRepo, sender: { login: 'jason' }, issue }, 'h-8')?.type, 'github.issue.reopened');
  assert.equal(webhookEventFor('issues', { action: 'closed', repository: pubRepo, sender: { login: 'jason' }, issue: { ...issue, state: 'closed' } }, 'h-9')?.type, 'github.issue.closed');

  const push = webhookEventFor('push', {
    repository: pubRepo, ref: 'refs/heads/main', before: '1'.repeat(40), after: '2'.repeat(40),
    created: false, deleted: false, forced: false, pusher: { name: 'jason' }, commits: [{ id: '2'.repeat(40) }], compare: 'https://github.com/acme/widgets/compare/1...2',
  }, 'h-10')!;
  assert.equal(push.type, 'github.push');
  assert.equal(push.data.branch, 'main');
  assert.equal(push.data.commitsCount, 1);

  const rel = webhookEventFor('release', {
    action: 'published', repository: pubRepo, sender: { login: 'jason' },
    release: { tag_name: 'v1.2.0', name: 'Release 1.2.0', body: 'Notes', prerelease: false, draft: false, html_url: 'https://github.com/acme/widgets/releases/tag/v1.2.0' },
  }, 'h-11')!;
  assert.equal(rel.type, 'github.release.published');
  assert.equal(rel.data.tag, 'v1.2.0');
});

test('webhookEventFor translates dependabot_alert webhooks into typed domain events', () => {
  const baseAlert = {
    number: 21,
    state: 'open',
    html_url: 'https://github.com/acme/widgets/security/dependabot/21',
    dependency: { package: { name: 'zod', ecosystem: 'npm' }, manifest_path: 'package-lock.json', scope: 'runtime' },
    security_advisory: { ghsa_id: 'GHSA-xxxx-yyyy-zzzz', cve_id: 'CVE-2026-0001', severity: 'HIGH', summary: 'Zod memory exhaustion' },
    security_vulnerability: { severity: 'HIGH', vulnerable_version_range: '< 4.6.6', first_patched_version: { identifier: '4.6.6' } },
  };
  const created = webhookEventFor('dependabot_alert', { action: 'created', repository: pubRepo, alert: baseAlert }, 'da-1')!;
  assert.equal(created.type, 'github.dependabot_alert.created');
  assert.equal(created.trust, 'public');
  assert.equal(created.id, 'github:da-1');
  assert.deepEqual(created.data, {
    owner: 'acme',
    repo: 'widgets',
    fullRepo: 'acme/widgets',
    isPrivate: false,
    number: 21,
    state: 'open',
    package: 'zod',
    ecosystem: 'npm',
    manifestPath: 'package-lock.json',
    scope: 'runtime',
    severity: 'high',
    ghsaId: 'GHSA-xxxx-yyyy-zzzz',
    cveId: 'CVE-2026-0001',
    summary: 'Zod memory exhaustion',
    vulnerableRange: '< 4.6.6',
    patchedVersion: '4.6.6',
    url: 'https://github.com/acme/widgets/security/dependabot/21',
  });

  const reopened = webhookEventFor('dependabot_alert', { action: 'reopened', repository: privRepo, alert: baseAlert }, 'da-2')!;
  assert.equal(reopened.type, 'github.dependabot_alert.reopened');
  assert.equal(reopened.trust, 'private');

  const reintroduced = webhookEventFor('dependabot_alert', { action: 'reintroduced', repository: pubRepo, alert: baseAlert }, 'da-3')!;
  assert.equal(reintroduced.type, 'github.dependabot_alert.reintroduced');

  // Dismissed/fixed actions and malformed alerts without a number are ignored.
  assert.equal(webhookEventFor('dependabot_alert', { action: 'dismissed', repository: pubRepo, alert: baseAlert }, 'da-4'), undefined);
  assert.equal(webhookEventFor('dependabot_alert', { action: 'fixed', repository: pubRepo, alert: baseAlert }, 'da-5'), undefined);
  assert.equal(webhookEventFor('dependabot_alert', { action: 'created', repository: pubRepo, alert: {} }, 'da-6'), undefined);
});
