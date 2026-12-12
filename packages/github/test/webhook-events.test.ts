import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webhookEventFor } from '../src/webhook-events.ts';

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

  // Private repository webhooks tag trust='private'.
  const privPr = webhookEventFor('pull_request', {
    action: 'labeled',
    repository: privRepo,
    label: { name: 'quack:review' },
    sender: { login: 'jason' },
    pull_request: { number: 5, title: 'Fix auth', body: '', head: { sha: 'aaa', ref: 'feat' }, base: { ref: 'main' }, labels: [{ name: 'quack:review' }], html_url: 'https://github.com/acme/secret/pull/5' },
  }, 'del-2')!;
  assert.equal(privPr.type, 'github.pr.labeled');
  assert.equal(privPr.trust, 'private');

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
