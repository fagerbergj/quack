import { expect, test } from 'vitest';
import type { ScheduleItem } from './api.ts';
import { buildTriggerGraph, layoutTriggerGraph } from './trigger-graph.ts';

const ev = (id: string, over: Partial<ScheduleItem>): ScheduleItem => ({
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
  ]);

  // Shared event collapses into a single Event node with 2 subscribers.
  const checksEv = model.events.find((e) => e.event === 'github.pr.checks_completed')!;
  expect(checksEv.triggerIds).toEqual(['sdlc/ci-to-fix', 'sdlc/dependabot-review']);

  // Dynamic target bucketing merges `github:{{fullRepo}}...` and `github:{{meta.fullRepo}}...` without hardcoded prefixes.
  const ghTarget = model.targets.find((t) => t.label === 'github:*')!;
  expect(ghTarget.triggerIds).toEqual(['sdlc/dependabot-review', 'sdlc/pr-review']);
  expect(model.targets.map((t) => t.label)).toEqual(['github:*', 'linear.sync', 'Linked session']);

  // Both match and notMatch chips appear on the trigger node.
  const ciFix = model.triggers.find((t) => t.schedule.id === 'sdlc/ci-to-fix')!;
  expect(ciFix.chips.map((c) => c.text)).toEqual(['conclusion=failure', 'author!=dependabot[bot]']);

  // Every trigger produces two directed edges: event -> trigger -> target.
  expect(model.edges).toHaveLength(8);

  const layout = await layoutTriggerGraph(model);
  expect(layout.positions.size).toBe(model.events.length + model.triggers.length + model.targets.length);
  expect(layout.width).toBeGreaterThan(0);
});
