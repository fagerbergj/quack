import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLinkKey, eventVars, matchesEvent, renderTemplate } from '../src/events.ts';

test('github.pr.checks_completed correlates to the PR link key so triggers can route via {{linkedSession}}', () => {
  // defaultLinkKey keys any github.pr.* event on pr:<fullRepo>#<number>, the same link artifact.delivered auto-registers.
  assert.equal(defaultLinkKey('github.pr.checks_completed', { fullRepo: 'acme/app', number: 42 }), 'pr:acme/app#42');

  const event = {
    id: 'github:del-cs-1', type: 'github.pr.checks_completed', trust: 'private',
    data: { fullRepo: 'acme/app', number: 42, headSha: 'sha2', headBranch: 'quack/1', conclusion: 'failure', status: 'completed', checkSuiteId: 7, url: 'https://github.com/acme/app/pull/42' },
  };
  // A failure-only trigger matches the completed suite and skips passing ones.
  const trigger = { event: 'github.pr.checks_completed', match: { conclusion: 'failure' } };
  assert.equal(matchesEvent(trigger, event, 's:1'), true);
  assert.equal(matchesEvent(trigger, { ...event, data: { ...event.data, conclusion: 'success' } }, 's:1'), false);

  // {{linkedSession}} renders from the correlated link once the implementer session is known.
  const vars = eventVars(event, 's:1', 'impl:acme/app#42');
  assert.equal(renderTemplate('{{linkedSession}}', vars), 'impl:acme/app#42');
  assert.equal(renderTemplate('{{conclusion}} on {{headBranch}}', vars), 'failure on quack/1');
});
