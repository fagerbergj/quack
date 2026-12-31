import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, test } from 'node:test';
import type { DomainEvent } from '@quack/sdk';
import { appClient } from '@quack/sdk/testing';
import type { GithubApp } from '../src/app.ts';
import { createGithubService } from '../src/service.ts';
import { webhookEventFor } from '../src/webhook-events.ts';

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

const pubRepo = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', private: false };
const privRepo = { owner: { login: 'acme' }, name: 'secret', full_name: 'acme/secret', private: true };

test('webhookEventFor translates GitHub webhooks into typed, trust-tagged domain events', () => {
  const issueEv = webhookEventFor('issues', {
    action: 'labeled', repository: pubRepo, label: { name: 'quack:implement' }, sender: { login: 'jason' },
    issue: { number: 10, title: 'Add dark mode', body: 'Support dark theme', labels: [{ name: 'quack:implement' }], html_url: 'https://github.com/acme/widgets/issues/10' },
  }, 'del-1')!;
  assert.deepEqual([issueEv.type, issueEv.trust, issueEv.id, issueEv.data.fullRepo, issueEv.data.label], ['github.issue.labeled', 'public', 'github:del-1', 'acme/widgets', 'quack:implement']);

  const privPr = webhookEventFor('pull_request', {
    action: 'labeled', repository: privRepo, label: { name: 'quack:review' }, sender: { login: 'jason' },
    pull_request: { number: 5, title: 'Fix auth', body: '', draft: true, user: { login: 'dependabot[bot]' }, head: { sha: 'aaa', ref: 'feat' }, base: { ref: 'main' }, labels: [{ name: 'quack:review' }], html_url: 'https://github.com/acme/secret/pull/5' },
  }, 'del-2')!;
  assert.deepEqual([privPr.type, privPr.trust, privPr.data.author, privPr.data.draft], ['github.pr.labeled', 'private', 'dependabot[bot]', true]);

  const selfReq = webhookEventFor('pull_request_review', {
    action: 'submitted', repository: pubRepo, pull_request: { number: 42, title: 'Dark mode', head: { sha: 'bbb' }, html_url: 'https://github.com/acme/widgets/pull/42' },
    review: { id: 9, state: 'commented', commit_id: 'bbb', user: { login: 'quack-jason[bot]' }, body: '**Verdict: request changes.** GitHub does not take this verdict...\n\nFix edge case.' },
  }, 'del-3')!;
  assert.deepEqual([selfReq.type, selfReq.data.state], ['github.pr.review_submitted', 'changes_requested']);

  const selfApprove = webhookEventFor('pull_request_review', {
    action: 'submitted', repository: pubRepo, pull_request: { number: 42, title: 'Dark mode', head: { sha: 'ccc' }, html_url: 'https://github.com/acme/widgets/pull/42' },
    review: { id: 10, state: 'commented', commit_id: 'ccc', user: { login: 'quack-jason[bot]' }, body: '**Verdict: approve.** LGTM.' },
  }, 'del-4')!;
  assert.equal(selfApprove.data.state, 'approved');

  const commentEv = webhookEventFor('issue_comment', {
    action: 'created', repository: pubRepo,
    issue: { number: 42, title: 'Dark mode', pull_request: {}, html_url: 'https://github.com/acme/widgets/pull/42' },
    comment: { body: '/fix tighten regex', author_association: 'OWNER', user: { login: 'jason' } },
  }, 'del-5')!;
  assert.deepEqual([commentEv.type, commentEv.data.isPr, commentEv.data.trusted, commentEv.data.command, commentEv.data.instruction], ['github.issue_comment', true, true, '/fix', 'tighten regex']);

  assert.equal(webhookEventFor('issues', { action: 'labeled', repository: pubRepo, label: { name: 'x' }, issue: { number: 1, pull_request: {} } }, 'del-6'), undefined);
  assert.equal(webhookEventFor('issues', { action: 'labeled', repository: pubRepo, label: { name: 'x' }, issue: { number: 1 } }, ''), undefined);
});

test('webhookEventFor translates completed check_suite webhooks into github.pr.checks_completed events', () => {
  const suitePayload = (repo: typeof pubRepo, action: string, cs: Record<string, unknown> = {}) => ({
    action, repository: repo,
    check_suite: { id: 30244150136, status: 'completed', conclusion: 'failure', head_sha: 'sha2', head_branch: 'quack/10-add-ttl', app: { slug: 'github-actions' }, url: 'https://api.github.com/repos/acme/widgets/check-suites/30244150136', pull_requests: [{ id: 1, number: 42 }], ...cs },
  });

  const pub = webhookEventFor('check_suite', suitePayload(pubRepo, 'completed'), 'del-cs-1')!;
  assert.deepEqual(
    [pub.type, pub.trust, pub.id, pub.data.fullRepo, pub.data.number, pub.data.headSha, pub.data.headBranch, pub.data.conclusion, pub.data.status, pub.data.appSlug, pub.data.checkSuiteId, pub.data.url],
    ['github.pr.checks_completed', 'public', 'github:del-cs-1', 'acme/widgets', 42, 'sha2', 'quack/10-add-ttl', 'failure', 'completed', 'github-actions', 30244150136, 'https://api.github.com/repos/acme/widgets/check-suites/30244150136'],
  );

  const priv = webhookEventFor('check_suite', suitePayload(privRepo, 'completed', { conclusion: 'SUCCESS' }), 'del-cs-2')!;
  assert.deepEqual([priv.trust, priv.data.conclusion], ['private', 'success']);
  assert.equal(webhookEventFor('check_suite', suitePayload(pubRepo, 'completed', { url: undefined }), 'del-cs-3')!.data.url, 'https://github.com/acme/widgets/pull/42');

  for (const [action, cs, id] of [['requested', {}, 'del-cs-4'], ['rerequested', {}, 'del-cs-5'], ['completed', { pull_requests: [] }, 'del-cs-6'], ['completed', { pull_requests: undefined }, 'del-cs-7']] as const) {
    assert.equal(webhookEventFor('check_suite', suitePayload(pubRepo, action, cs), id), undefined, id);
  }
  assert.equal(webhookEventFor('check_suite', suitePayload(pubRepo, 'completed', { pull_requests: [{ number: 'draft' }, { number: 7 }] }), 'del-cs-8')!.data.number, 7);
});

test('webhook enriches github.pr.checks_completed with PR metadata and degrades gracefully on GitHub errors', async () => {
  const secret = 'cs-enrich-secret';
  const sign = (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  const emitted: DomainEvent[] = [];
  const prs: Record<number, Record<string, unknown>> = {
    50: { number: 50, state: 'open', draft: false, title: 'build(deps): bump vitest', user: { login: 'dependabot[bot]' }, base: { ref: 'main' }, labels: [{ name: 'dependencies' }], html_url: 'https://github.com/acme/widgets/pull/50' },
    51: { number: 51, state: 'open', draft: false, title: 'feat: cache', user: { login: 'jason' }, base: { ref: 'main' }, labels: [], html_url: 'https://github.com/acme/widgets/pull/51' },
  };
  const app: GithubApp = {
    slug: async () => 'quack-bot', tokenFor: async () => 'ghs_stub',
    listInstallationRepos: async () => [],
    credentialFor: async () => ({ token: 'ghs_stub', expiresAt: '2099-01-01T00:00:00Z' }),
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    asInstallation: async (_owner, _repo, _method, path) => {
      const n = Number(/\/pulls\/(\d+)$/.exec(path)?.[1] ?? 0);
      if (n === 52) throw new Error('GitHub 502');
      return { status: 200, json: prs[n] ?? {}, link: '' };
    },
  };
  const svc = createGithubService(app, { webhookSecret: secret, distributorUrl: 'http://distributor', emit: (ev) => emitted.push(ev) });
  cleanups.push(() => svc.stop());
  const api = appClient(svc);

  const postSuite = (delivery: string, prNumber: number, conclusion: string) => {
    const raw = JSON.stringify({
      action: 'completed', repository: pubRepo,
      check_suite: { id: prNumber, status: 'completed', conclusion, head_sha: `sha-${prNumber}`, head_branch: 'dependabot/npm/vitest', app: { slug: 'github-actions' }, url: `https://api.github.com/repos/acme/widgets/check-suites/${prNumber}`, pull_requests: [{ id: prNumber, number: prNumber }] },
    });
    return api.post('/webhook', raw, { 'x-github-event': 'check_suite', 'x-github-delivery': delivery, 'x-hub-signature-256': sign(raw) }).then((r) => r.status);
  };

  assert.deepEqual([await postSuite('enr-1', 50, 'success'), await postSuite('enr-2', 51, 'failure'), await postSuite('enr-3', 52, 'failure'), emitted.length], [202, 202, 202, 3]);
  assert.deepEqual(emitted[0]!.data, {
    owner: 'acme', repo: 'widgets', fullRepo: 'acme/widgets', isPrivate: false,
    number: 50, headSha: 'sha-50', headBranch: 'dependabot/npm/vitest', conclusion: 'success', status: 'completed',
    appSlug: 'github-actions', checkSuiteId: 50, author: 'dependabot[bot]', state: 'open', draft: false,
    title: 'build(deps): bump vitest', baseRef: 'main', labels: ['dependencies'], url: 'https://github.com/acme/widgets/pull/50',
  });
  assert.deepEqual([emitted[1]!.data.author, emitted[2]!.data.author, emitted[2]!.data.url], ['jason', undefined, 'https://api.github.com/repos/acme/widgets/check-suites/52']);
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
  assert.deepEqual([closed.type, closed.data.merged], ['github.pr.closed', true]);
  assert.equal(webhookEventFor('pull_request', { action: 'ready_for_review', repository: pubRepo, sender: { login: 'jason' }, pull_request: basePr }, 'h-4')?.type, 'github.pr.ready_for_review');

  const rev = webhookEventFor('pull_request_review', { action: 'submitted', repository: pubRepo, pull_request: basePr, review: { id: 99, state: 'approved', commit_id: 'd'.repeat(40), user: { login: 'quack-jason[bot]' }, body: 'Approve.' } }, 'h-5')!;
  assert.deepEqual([rev.type, rev.data.prAuthor, rev.data.prState, rev.data.draft, rev.data.baseRef, rev.data.headRef, rev.data.labels], ['github.pr.review_submitted', 'dependabot[bot]', 'open', false, 'main', 'dependabot/npm/zod', ['dependencies']]);

  const rc = webhookEventFor('pull_request_review_comment', { action: 'created', repository: pubRepo, pull_request: basePr, comment: { id: 500, in_reply_to_id: 400, path: 'src/a.ts', line: 12, body: '/fix handle null', author_association: 'OWNER', user: { login: 'jason' }, html_url: 'https://github.com/acme/widgets/pull/77#discussion_r500' } }, 'h-6')!;
  assert.deepEqual([rc.type, rc.data.path, rc.data.line, rc.data.inReplyToId, rc.data.command, rc.data.instruction, rc.data.trusted], ['github.pr.review_comment', 'src/a.ts', 12, 400, '/fix', 'handle null', true]);

  const issue = { number: 12, state: 'open', title: 'Bug', body: 'Details', user: { login: 'jason' }, labels: [], html_url: 'https://github.com/acme/widgets/issues/12' };
  assert.equal(webhookEventFor('issues', { action: 'opened', repository: pubRepo, sender: { login: 'jason' }, issue }, 'h-7')?.type, 'github.issue.opened');
  assert.equal(webhookEventFor('issues', { action: 'reopened', repository: pubRepo, sender: { login: 'jason' }, issue }, 'h-8')?.type, 'github.issue.reopened');
  assert.equal(webhookEventFor('issues', { action: 'closed', repository: pubRepo, sender: { login: 'jason' }, issue: { ...issue, state: 'closed' } }, 'h-9')?.type, 'github.issue.closed');

  const push = webhookEventFor('push', { repository: pubRepo, ref: 'refs/heads/main', before: '1'.repeat(40), after: '2'.repeat(40), created: false, deleted: false, forced: false, pusher: { name: 'jason' }, commits: [{ id: '2'.repeat(40) }], compare: 'https://github.com/acme/widgets/compare/1...2' }, 'h-10')!;
  assert.deepEqual([push.type, push.data.branch, push.data.commitsCount], ['github.push', 'main', 1]);

  const rel = webhookEventFor('release', { action: 'published', repository: pubRepo, sender: { login: 'jason' }, release: { tag_name: 'v1.2.0', name: 'Release 1.2.0', body: 'Notes', prerelease: false, draft: false, html_url: 'https://github.com/acme/widgets/releases/tag/v1.2.0' } }, 'h-11')!;
  assert.deepEqual([rel.type, rel.data.tag], ['github.release.published', 'v1.2.0']);
});

test('webhookEventFor translates dependabot_alert webhooks into typed domain events', () => {
  const baseAlert = {
    number: 21, state: 'open', html_url: 'https://github.com/acme/widgets/security/dependabot/21',
    dependency: { package: { name: 'zod', ecosystem: 'npm' }, manifest_path: 'package-lock.json', scope: 'runtime' },
    security_advisory: { ghsa_id: 'GHSA-xxxx-yyyy-zzzz', cve_id: 'CVE-2026-0001', severity: 'HIGH', summary: 'Zod memory exhaustion' },
    security_vulnerability: { severity: 'HIGH', vulnerable_version_range: '< 4.6.6', first_patched_version: { identifier: '4.6.6' } },
  };
  const created = webhookEventFor('dependabot_alert', { action: 'created', repository: pubRepo, alert: baseAlert }, 'da-1')!;
  assert.deepEqual([created.type, created.trust, created.id], ['github.dependabot_alert.created', 'public', 'github:da-1']);
  assert.deepEqual(created.data, {
    owner: 'acme', repo: 'widgets', fullRepo: 'acme/widgets', isPrivate: false, number: 21, state: 'open',
    package: 'zod', ecosystem: 'npm', manifestPath: 'package-lock.json', scope: 'runtime', severity: 'high',
    ghsaId: 'GHSA-xxxx-yyyy-zzzz', cveId: 'CVE-2026-0001', summary: 'Zod memory exhaustion',
    vulnerableRange: '< 4.6.6', patchedVersion: '4.6.6', url: 'https://github.com/acme/widgets/security/dependabot/21',
  });
  assert.deepEqual([webhookEventFor('dependabot_alert', { action: 'reopened', repository: privRepo, alert: baseAlert }, 'da-2')!.type, webhookEventFor('dependabot_alert', { action: 'reopened', repository: privRepo, alert: baseAlert }, 'da-2')!.trust], ['github.dependabot_alert.reopened', 'private']);
  assert.equal(webhookEventFor('dependabot_alert', { action: 'reintroduced', repository: pubRepo, alert: baseAlert }, 'da-3')!.type, 'github.dependabot_alert.reintroduced');
  assert.equal(webhookEventFor('dependabot_alert', { action: 'dismissed', repository: pubRepo, alert: baseAlert }, 'da-4'), undefined);
  assert.equal(webhookEventFor('dependabot_alert', { action: 'fixed', repository: pubRepo, alert: baseAlert }, 'da-5'), undefined);
  assert.equal(webhookEventFor('dependabot_alert', { action: 'created', repository: pubRepo, alert: {} }, 'da-6'), undefined);
});
