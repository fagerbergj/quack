import { expect, test } from 'vitest';
import type { AutomationItem } from './api.ts';
import { buildTriggerGraph, formatMatchFilters, humanizeEvent, layoutTriggerGraph, parseMatchFilters, peakRound, relativeAge } from './trigger-graph.ts';

const ev = (id: string, over: Partial<AutomationItem>): AutomationItem => ({
  id,
  agent: 'quack',
  sessionKey: 'impl:{{fullRepo}}#{{number}}',
  input: 'go',
  lastRun: null,
  nextRun: null,
  missedRuns: [],
  on: { event: 'github.issue.labeled', match: { label: 'quack:implement' } },
  ...over,
});

test('buildTriggerGraph derives generic Event -> Trigger -> Target layers with dynamic target bucketing', async () => {
  const model = buildTriggerGraph([
    ev('sdlc/dependabot-review', {
      on: { event: 'github.pr.checks_completed', match: { author: 'dependabot[bot]', conclusion: 'success' } },
      sessionKey: 'github:{{fullRepo}}#{{number}}',
    }),
    ev('sdlc/ci-to-fix', {
      on: { event: 'github.pr.checks_completed', match: { conclusion: 'failure' }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3 } },
      sessionKey: '{{linkedSession}}',
    }),
    ev('sdlc/pr-review', {
      on: { event: 'github.pr.labeled', match: { label: 'quack:review' } },
      sessionKey: 'github:{{meta.fullRepo}}#{{meta.number}}',
    }),
    ev('custom/sync-linear', {
      agent: undefined,
      workflow: 'linear.sync',
      on: { event: 'linear.issue.updated' },
      sessionKey: 'linear:{{id}}',
    }),
    ev('sdlc/dependabot-auto-merge', {
      agent: undefined,
      action: 'github.merge_pull_request',
      params: { owner: '{{owner}}', repo: '{{repo}}', number: '{{number}}', headSha: '{{headSha}}' },
      sessionKey: undefined,
      input: undefined,
      on: { event: 'github.pr.review_submitted', match: { state: 'approved', prAuthor: 'dependabot[bot]' } },
    }),
  ]);

  // Shared event collapses into a single Event node with 2 subscribers.
  const checksEv = model.events.find((e) => e.event === 'github.pr.checks_completed')!;
  expect(checksEv.triggerIds).toEqual(['sdlc/ci-to-fix', 'sdlc/dependabot-review']);

  // Dynamic target bucketing merges `github:{{fullRepo}}...` and `github:{{meta.fullRepo}}...` without hardcoded prefixes.
  const ghTarget = model.targets.find((t) => t.label === 'github:*')!;
  expect(ghTarget.triggerIds).toEqual(['sdlc/dependabot-review', 'sdlc/pr-review']);
  expect(model.targets.map((t) => t.label)).toEqual(['github:*', 'github.merge_pull_request', 'linear.sync', 'Linked session']);
  expect(model.targets.find((t) => t.label === 'github.merge_pull_request')?.kind).toBe('action');

  // Both match and notMatch chips appear on the trigger node.
  const ciFix = model.triggers.find((t) => t.schedule.id === 'sdlc/ci-to-fix')!;
  expect(ciFix.chips.map((c) => c.text)).toEqual(['conclusion=failure', 'author!=dependabot[bot]']);

  // Every trigger produces two directed edges: event -> trigger -> target.
  expect(model.edges).toHaveLength(10);

  const layout = await layoutTriggerGraph(model);
  expect(layout.positions.size).toBe(model.events.length + model.triggers.length + model.targets.length);
  expect(layout.width).toBeGreaterThan(0);
});

test('parseMatchFilters / formatMatchFilters round-trip arrays, booleans, and exclusions; relativeAge and peakRound summarize status', () => {
  const formatted = formatMatchFilters(
    { label: ['quack:plan', 'quack:implement'], isPr: true, state: 'open' },
    { author: 'dependabot[bot]' },
  );
  expect(formatted).toBe('label=quack:plan|quack:implement, isPr=true, state=open, author!=dependabot[bot]');
  expect(parseMatchFilters(formatted)).toEqual({
    match: { label: ['quack:plan', 'quack:implement'], isPr: true, state: 'open' },
    notMatch: { author: 'dependabot[bot]' },
  });

  const now = Date.parse('2026-12-12T18:00:00Z');
  expect(relativeAge('2026-12-12T17:59:30Z', now)).toBe('just now');
  expect(relativeAge('2026-12-12T17:48:00Z', now)).toBe('12m ago');
  expect(relativeAge('2026-12-12T15:00:00Z', now)).toBe('3h ago');
  expect(relativeAge('2026-12-10T18:00:00Z', now)).toBe('2d ago');
  expect(relativeAge('not-a-date', now)).toBeUndefined();
  expect(relativeAge(null, now)).toBeUndefined();

  expect(peakRound(ev('a', { rounds: [] }))).toBeUndefined();
  expect(peakRound(ev('a', {
    on: { event: 'e', when: { maxRounds: 3 } },
    rounds: [{ roundKey: 'k1', count: 1, updated: '2026-12-12T00:00:00Z' }, { roundKey: 'k2', count: 2, updated: '2026-12-12T01:00:00Z' }],
  }))).toEqual({ count: 2, max: 3, capped: false });
  expect(peakRound(ev('a', {
    on: { event: 'e', when: { maxRounds: 3 } },
    rounds: [{ roundKey: 'k1', count: 3, updated: '2026-12-12T00:00:00Z' }],
  }))).toEqual({ count: 3, max: 3, capped: true });

  expect(humanizeEvent('github.dependabot_alert.created')).toBe('GitHub dependabot alert created');
  expect(humanizeEvent('remarkable.document.deleted')).toBe('reMarkable document deleted');
  expect(humanizeEvent('github.pr.labeled')).toBe('PR labeled');
});
