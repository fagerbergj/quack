import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import { manifest } from '../src/manifest.ts';
import { settingsProblems } from '../src/settings.ts';
import { deriveDeterministicTriage, EXTENSION_NAMESPACES, isRoutineLabelPath, mergeDeliverables, mergeLabels } from '../src/triage.ts';
import {
  createAutomationsHarness, ev, makeMockSessionDistributor as makeMockDistributor,
  type MockDeliverable, type MockLabel,
} from './helpers.ts';

const h = createAutomationsHarness();
afterEach(() => h.cleanup());

test('deriveDeterministicTriage derives labels and deliverables from session keys and events', () => {
  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'github:acme/Quack#42' }), {
    labels: [{ path: 'github/quack/reviews', source: 'rule', rule: 'session key (github PR review)' }],
    deliverables: [{ kind: 'github.pr', ref: 'acme/Quack#42', url: 'https://github.com/acme/Quack/pull/42', status: 'open' }],
  });

  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'impl:acme/lintdec#7' }), {
    labels: [{ path: 'github/lintdec/issues', source: 'rule', rule: 'session key (issue implementation)' }],
    deliverables: [{ kind: 'github.issue', ref: 'acme/lintdec#7', url: 'https://github.com/acme/lintdec/issues/7', status: 'open' }],
  });

  for (const prefix of ['test-audit', 'doc-audit', 'code-hygiene', 'dep-adopt', 'maint']) {
    assert.deepEqual(deriveDeterministicTriage({ sessionKey: `${prefix}:acme/quack` }), {
      labels: [{ path: 'github/quack/routines', source: 'rule', rule: 'session key (repo routine)' }],
      deliverables: [],
    }, prefix);
  }

  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'mockups:landing' }).labels.map((l) => l.path), ['mockups']);
  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'mockups:acme/quack:inbox' }).labels.map((l) => l.path), ['mockups/quack']);
  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'sentry:quack-backend#42' }).labels.map((l) => l.path), ['sentry/quack-backend']);
  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'sentry:Quack Backend#42' }).labels.map((l) => l.path), ['sentry/quack-backend']);
  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'sentry:---#42' }).labels.map((l) => l.path), ['sentry']);
  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'sentry:triage' }).labels.map((l) => l.path), ['sentry']);
  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'homelab:alerts:disk' }).labels.map((l) => l.path), ['homelab']);
  assert.deepEqual(deriveDeterministicTriage({ sessionKey: 'homelab:updates' }).labels.map((l) => l.path), ['homelab/routines']);
  for (const prefix of ['briefing', 'inbox', 'news', 'watch']) {
    assert.deepEqual(deriveDeterministicTriage({ sessionKey: `${prefix}:daily` }).labels.map((l) => l.path), [`${prefix}/routines`], prefix);
  }
  for (const ns of ['research', 'sleeper', 'contracts', 'doctor', 'eval', 'memory', 'remarkable', 'playtest', 'computer-use']) {
    assert.deepEqual(deriveDeterministicTriage({ sessionKey: `${ns}:run-1` }).labels.map((l) => l.path), [ns], ns);
  }

  // Structured Sleeper keys derive sleeper/season-X/week-Y (NFL season: Jan–Apr belong to prior year).
  assert.deepEqual(
    deriveDeterministicTriage({ sessionKey: 'sleeper:1356407594683482112:17:trends', createdAt: '2026-12-29T09:30:04.470Z' }).labels,
    [{ path: 'sleeper/season-2026/week-17', source: 'rule', rule: 'session key (sleeper)' }],
  );
  assert.deepEqual(
    deriveDeterministicTriage({ sessionKey: 'sleeper:1356407594683482112:18:lineup', createdAt: '2027-01-03T14:00:00.000Z' }).labels.map((l) => l.path),
    ['sleeper/season-2026/week-18'],
  );
  assert.deepEqual(
    deriveDeterministicTriage({ sessionKey: 'sleeper:999:1:waivers', createdAt: '2027-09-10T12:00:00.000Z' }).labels.map((l) => l.path),
    ['sleeper/season-2027/week-1'],
  );
  assert.deepEqual(
    deriveDeterministicTriage({
      sessionKey: 'sleeper:999:4:digest',
      createdAt: '2027-01-10T12:00:00.000Z',
      event: { type: 'sleeper.nfl.week_changed', data: { season: '2025' } },
    }).labels.map((l) => l.path),
    ['sleeper/season-2025/week-4'],
  );
  assert.deepEqual(
    deriveDeterministicTriage({ sessionKey: 'sleeper:999:17:trends' }).labels.map((l) => l.path),
    ['sleeper/week-17'],
  );
  assert.deepEqual(
    deriveDeterministicTriage({ sessionKey: 'sleeper:999:0:trends', createdAt: '2026-08-20T12:00:00.000Z' }).labels.map((l) => l.path),
    ['sleeper/season-2026'],
  );

  const prEv = deriveDeterministicTriage({
    sessionKey: 'work:1',
    event: { type: 'github.pr.opened', data: { fullRepo: 'acme/quack', number: 99, url: 'https://github.com/acme/quack/pull/99' } },
  });
  assert.deepEqual(prEv, {
    labels: [{ path: 'github/quack/prs', source: 'rule', rule: 'event (github PR)' }],
    deliverables: [{ kind: 'github.pr', ref: 'acme/quack#99', url: 'https://github.com/acme/quack/pull/99', status: 'open' }],
  });

  const alertEv = deriveDeterministicTriage({
    sessionKey: 'dependabot-alert:acme/quack#5',
    event: { type: 'github.dependabot_alert.created', data: { fullRepo: 'acme/quack', number: 5, url: 'https://github.com/acme/quack/security/dependabot/5' } },
  });
  assert.deepEqual(alertEv.labels.map((l) => l.path), ['github/quack/issues']);
  assert.deepEqual(alertEv.deliverables, [{ kind: 'dependabot.alert', ref: 'acme/quack#5', url: 'https://github.com/acme/quack/security/dependabot/5', status: 'open' }]);
});

test('mergeLabels preserves user/locked labels and never re-adds dismissed labels', () => {
  const existing: MockLabel[] = [
    { path: 'quack/prs', source: 'user', locked: true },
    { path: 'custom/tag', source: 'user' },
    { path: 'quack/issues', source: 'model' },
  ];
  const derived: MockLabel[] = [
    { path: 'quack/prs', source: 'rule', rule: 'event' },
    { path: 'quack/issues', source: 'rule', rule: 'key' },
    { path: 'homelab', source: 'rule', rule: 'key' },
    { path: 'quack/reviews', source: 'rule', rule: 'key' },
  ];
  const merged = mergeLabels(existing, derived, ['homelab']);
  assert.equal(merged.changed, true);
  assert.deepEqual(merged.labels, [
    { path: 'quack/prs', source: 'user', locked: true },
    { path: 'custom/tag', source: 'user' },
    { path: 'quack/issues', source: 'rule', rule: 'key' },
    { path: 'quack/reviews', source: 'rule', rule: 'key' },
  ]);

  const second = mergeLabels(merged.labels, derived, ['homelab']);
  assert.equal(second.changed, false);

  // Supersedes legacy rule-added routines/<ns> and homelab when migrating to <ns>/routines, while sparing user/locked labels.
  const migratedRoutine = mergeLabels(
    [{ path: 'routines/briefing', source: 'rule', rule: 'session key (routine)' }],
    deriveDeterministicTriage({ sessionKey: 'briefing:daily' }).labels,
  );
  assert.equal(migratedRoutine.changed, true);
  assert.deepEqual(migratedRoutine.labels.map((l) => l.path), ['briefing/routines']);

  const migratedHomelab = mergeLabels(
    [{ path: 'homelab', source: 'rule', rule: 'session key (homelab)' }],
    deriveDeterministicTriage({ sessionKey: 'homelab:updates' }).labels,
  );
  assert.equal(migratedHomelab.changed, true);
  assert.deepEqual(migratedHomelab.labels.map((l) => l.path), ['homelab/routines']);

  const userKept = mergeLabels(
    [{ path: 'routines/briefing', source: 'user', locked: true }],
    deriveDeterministicTriage({ sessionKey: 'briefing:daily' }).labels,
  );
  assert.deepEqual(userKept.labels.map((l) => l.path), ['routines/briefing', 'briefing/routines']);

  // Supersedes legacy rule-added <repo>/{prs,issues,reviews,routines} and <repo>/mockups when migrating to github/<repo>/* and mockups/<repo>.
  for (const [legacyPath, sessionKey, expectedPath] of [
    ['quack/reviews', 'github:acme/quack#1', 'github/quack/reviews'],
    ['quack/issues', 'impl:acme/quack#2', 'github/quack/issues'],
    ['quack/routines', 'test-audit:acme/quack', 'github/quack/routines'],
    ['quack/mockups', 'mockups:acme/quack:inbox', 'mockups/quack'],
  ] as const) {
    const migrated = mergeLabels(
      [{ path: legacyPath, source: 'rule', rule: 'legacy' }],
      deriveDeterministicTriage({ sessionKey }).labels,
    );
    assert.equal(migrated.changed, true, legacyPath);
    assert.deepEqual(migrated.labels.map((l) => l.path), [expectedPath], legacyPath);
  }

  const migratedPr = mergeLabels(
    [{ path: 'quack/prs', source: 'rule', rule: 'legacy' }],
    [{ path: 'github/quack/prs', source: 'rule', rule: 'event (github PR)' }],
  );
  assert.equal(migratedPr.changed, true);
  assert.deepEqual(migratedPr.labels.map((l) => l.path), ['github/quack/prs']);

  // User-owned or locked legacy labels are preserved during github/* migration; dismissed new labels do not drop legacy labels.
  const userLegacy = mergeLabels(
    [
      { path: 'quack/reviews', source: 'user', locked: true },
      { path: 'quack/issues', source: 'rule', locked: true },
    ],
    [
      { path: 'github/quack/reviews', source: 'rule', rule: 'key' },
      { path: 'github/quack/issues', source: 'rule', rule: 'key' },
    ],
  );
  assert.deepEqual(userLegacy.labels.map((l) => l.path), ['quack/reviews', 'quack/issues', 'github/quack/reviews', 'github/quack/issues']);

  const dismissedNew = mergeLabels(
    [{ path: 'quack/reviews', source: 'rule', rule: 'legacy' }],
    [{ path: 'github/quack/reviews', source: 'rule', rule: 'key' }],
    ['github/quack/reviews'],
  );
  assert.equal(dismissedNew.changed, false);
  assert.deepEqual(dismissedNew.labels.map((l) => l.path), ['quack/reviews']);

  // Upgrading flat sleeper or week-only rule labels to sleeper/season-X/week-Y drops legacy rule labels while preserving user labels.
  const migratedSleeper = mergeLabels(
    [
      { path: 'sleeper', source: 'rule', rule: 'session key (extension namespace)' },
      { path: 'sleeper/week-17', source: 'rule', rule: 'session key (sleeper)' },
    ],
    deriveDeterministicTriage({ sessionKey: 'sleeper:1356407594683482112:17:trends', createdAt: '2026-12-29T09:30:04.470Z' }).labels,
  );
  assert.equal(migratedSleeper.changed, true);
  assert.deepEqual(migratedSleeper.labels.map((l) => l.path), ['sleeper/season-2026/week-17']);
});

test('EXTENSION_NAMESPACES stays in parity with web sessionTree fallback', () => {
  const webSource = readFileSync(resolve(import.meta.dirname, '../../web/src/sessionTree.ts'), 'utf8');
  const match = /const EXTENSION_NAMESPACES = new Set\(\[([\s\S]*?)\]\);/.exec(webSource);
  assert.ok(match, 'expected EXTENSION_NAMESPACES in packages/web/src/sessionTree.ts');
  const webNamespaces = [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(webNamespaces, [...EXTENSION_NAMESPACES].sort());
});

test('mergeDeliverables deduplicates by kind+ref without downgrading resolved status and upgrades legacy bare entries in place', () => {
  const existing: MockDeliverable[] = [
    { kind: 'github.pr', ref: 'acme/quack#1', url: 'https://github.com/acme/quack/pull/1', status: 'merged', deliveredAt: '2026-12-10T00:00:00.000Z' },
  ];
  const same = mergeDeliverables(existing, [{ kind: 'github.pr', ref: 'acme/quack#1', status: 'open' }]);
  assert.equal(same.changed, false);
  assert.equal(same.deliverables[0]?.status, 'merged');

  const added = mergeDeliverables(existing, [{ kind: 'github.pr', ref: 'acme/quack#2', url: 'https://github.com/acme/quack/pull/2', status: 'open' }]);
  assert.equal(added.changed, true);
  assert.equal(added.deliverables.length, 2);

  // Bare legacy entry upgrades in place instead of creating a duplicate that would block auto-archive.
  const bareUpgraded = mergeDeliverables(
    [{ kind: 'github.pr' }],
    [{ kind: 'github.pr', ref: 'acme/quack#9', url: 'https://github.com/acme/quack/pull/9', status: 'open' }],
  );
  assert.equal(bareUpgraded.changed, true);
  assert.deepEqual(bareUpgraded.deliverables, [
    { kind: 'github.pr', ref: 'acme/quack#9', url: 'https://github.com/acme/quack/pull/9', status: 'open' },
  ]);

  // Bare derived entry does not duplicate an existing ref-bearing entry of the same kind.
  const bareDerived = mergeDeliverables(existing, [{ kind: 'github.pr' }]);
  assert.equal(bareDerived.changed, false);
  assert.equal(bareDerived.deliverables.length, 1);
});

test('isRoutineLabelPath matches any path containing a routines segment', () => {
  for (const p of ['routines', 'routines/briefing', 'quack/routines', 'github/quack/routines', 'quack/routines/daily', 'a/routines/b/c']) {
    assert.equal(isRoutineLabelPath(p), true, p);
  }
  for (const p of ['quack/prs', 'github/quack/prs', 'my-routines', 'routines2/daily', 'quack/routine']) {
    assert.equal(isRoutineLabelPath(p), false, p);
  }
});

test('session.created and artifact.delivered trigger deterministic auto-triage while respecting user/dismissed labels', async () => {
  const mock = makeMockDistributor([
    { key: 'github:acme/quack#12', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'impl:acme/quack#9', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z', dismissedLabels: ['github/quack/issues'] },
    { key: 'work:pr', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
  ]);
  const { svc, api } = h.start({ fetch: mock.doFetch });

  await svc.dispatchEvent('github:acme/quack#12', ev('session.created', { agent: 'quack', createdAt: 1000 }, { id: 'c1' }));
  assert.deepEqual(mock.map.get('github:acme/quack#12')?.labels, [{ path: 'github/quack/reviews', source: 'rule', rule: 'session key (github PR review)' }]);
  assert.deepEqual(mock.map.get('github:acme/quack#12')?.expectedDeliverables, [
    { kind: 'github.pr', ref: 'acme/quack#12', url: 'https://github.com/acme/quack/pull/12', status: 'open' },
  ]);

  mock.map.set('sleeper:1356407594683482112:17:trends', {
    key: 'sleeper:1356407594683482112:17:trends',
    state: 'idle',
    pinned: false,
    pendingAsks: 0,
    createdAt: '2026-12-29T09:30:04.470Z',
    lastActivity: '2027-01-01T09:31:13.764Z',
  });
  await svc.dispatchEvent('sleeper:1356407594683482112:17:trends', ev('session.created', { agent: 'sleeper.trends', createdAt: 1000 }, { id: 'c-sleeper' }));
  assert.deepEqual(mock.map.get('sleeper:1356407594683482112:17:trends')?.labels, [
    { path: 'sleeper/season-2026/week-17', source: 'rule', rule: 'session key (sleeper)' },
  ]);

  await svc.dispatchEvent('impl:acme/quack#9', ev('session.created', { agent: 'quack', createdAt: 1000 }, { id: 'c2' }));
  assert.equal(mock.map.get('impl:acme/quack#9')?.labels, undefined, 'dismissed label is never re-added');
  assert.equal(mock.map.get('impl:acme/quack#9')?.expectedDeliverables?.[0]?.ref, 'acme/quack#9');

  await svc.dispatchEvent('work:pr', ev('artifact.delivered', { kind: 'github.pr', version: 1, where: 'github', link: 'https://github.com/acme/quack/pull/55', at: 2000 }, { id: 'd1' }));
  assert.deepEqual(mock.map.get('work:pr')?.labels, [{ path: 'github/quack/prs', source: 'rule', rule: 'artifact delivered (github PR)' }]);
  assert.deepEqual(mock.map.get('work:pr')?.expectedDeliverables, [
    { kind: 'github.pr', ref: 'acme/quack#55', url: 'https://github.com/acme/quack/pull/55', status: 'open' },
  ]);

  // Webhook PR synchronize, issue opened, and dependabot alert deterministically merge labels + deliverables onto target sessions (including linked sessions).
  mock.map.set('dependabot-alert:acme/quack#7', { key: 'dependabot-alert:acme/quack#7', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' });
  mock.map.set('sec:linked-7', { key: 'sec:linked-7', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' });
  await api('PUT', '/links/alert%3Aacme%2Fquack%237', { sessionKey: 'sec:linked-7' });
  await svc.dispatchEvent('', ev('github.pr.synchronize', { fullRepo: 'acme/quack', number: 55, url: 'https://github.com/acme/quack/pull/55' }, { id: 'sync-55' }));
  await svc.dispatchEvent('', ev('github.issue.opened', { fullRepo: 'acme/quack', number: 9, url: 'https://github.com/acme/quack/issues/9' }, { id: 'open-9' }));
  await svc.dispatchEvent('', ev('github.dependabot_alert.created', { fullRepo: 'acme/quack', number: 7, linkKey: 'alert:acme/quack#7', url: 'https://github.com/acme/quack/security/dependabot/7' }, { id: 'alert-7' }));
  assert.deepEqual(mock.map.get('dependabot-alert:acme/quack#7')?.labels, [{ path: 'github/quack/issues', source: 'rule', rule: 'session key (dependabot alert)' }]);
  assert.equal(mock.map.get('dependabot-alert:acme/quack#7')?.expectedDeliverables?.[0]?.ref, 'acme/quack#7');
  assert.deepEqual(mock.map.get('sec:linked-7')?.labels, [{ path: 'github/quack/issues', source: 'rule', rule: 'event (dependabot alert)' }]);
  assert.equal(mock.map.get('sec:linked-7')?.expectedDeliverables?.[0]?.ref, 'acme/quack#7');
});

test('multi-deliverable webhook lifecycle updates status, uniformly auto-archives when all resolve, spares routines/pinned/running, and reopens cleanly', async () => {
  const mock = makeMockDistributor([
    {
      key: 'feat:multi',
      state: 'idle',
      pinned: false,
      pendingAsks: 0,
      lastActivity: '2026-12-10T00:00:00Z',
      labels: [{ path: 'quack/prs', source: 'rule' }],
      expectedDeliverables: [
        { kind: 'github.pr', ref: 'acme/quack#10', url: 'https://github.com/acme/quack/pull/10', status: 'open' },
        { kind: 'github.pr', ref: 'acme/quack#11', url: 'https://github.com/acme/quack/pull/11', status: 'open' },
      ],
    },
    {
      key: 'routine:custom',
      state: 'idle',
      pinned: false,
      pendingAsks: 0,
      lastActivity: '2026-12-10T00:00:00Z',
      labels: [{ path: 'quack/routines/daily', source: 'rule' }],
      expectedDeliverables: [
        { kind: 'github.pr', ref: 'acme/quack#11', url: 'https://github.com/acme/quack/pull/11', status: 'open' },
      ],
    },
    {
      key: 'grouped:pr',
      state: 'idle',
      pinned: false,
      group: 'Release',
      pendingAsks: 0,
      lastActivity: '2026-12-10T00:00:00Z',
      expectedDeliverables: [
        { kind: 'github.pr', ref: 'acme/quack#11', url: 'https://github.com/acme/quack/pull/11', status: 'open' },
      ],
    },
    {
      key: 'grouped:issue',
      state: 'stopped',
      pinned: false,
      group: 'Release',
      pendingAsks: 0,
      lastActivity: '2026-12-10T00:00:00Z',
      expectedDeliverables: [
        { kind: 'github.issue', ref: 'acme/quack#20', url: 'https://github.com/acme/quack/issues/20', status: 'open' },
      ],
    },
    {
      key: 'issue:multi',
      state: 'stopped',
      pinned: false,
      pendingAsks: 0,
      lastActivity: '2026-12-10T00:00:00Z',
      expectedDeliverables: [
        { kind: 'github.issue', ref: 'acme/quack#20', url: 'https://github.com/acme/quack/issues/20', status: 'open' },
      ],
    },
  ]);
  const { svc } = h.start({ fetch: mock.doFetch });

  // Closing PR #10 marks it merged, but feat:multi stays open because PR #11 is still open.
  await svc.dispatchEvent('', ev('github.pr.closed', { fullRepo: 'acme/quack', number: 10, merged: true }, { id: 'close-10', at: Date.parse('2026-12-12T10:00:00.000Z') }));
  assert.equal(mock.map.get('feat:multi')?.state, 'idle');
  assert.equal(mock.map.get('feat:multi')?.expectedDeliverables?.[0]?.status, 'merged');
  assert.equal(mock.map.get('feat:multi')?.expectedDeliverables?.[0]?.deliveredAt, '2026-12-12T10:00:00.000Z');
  assert.equal(mock.map.get('feat:multi')?.expectedDeliverables?.[1]?.status, 'open');

  // Closing PR #11 (unmerged) resolves the last deliverable on feat:multi -> auto-archives!
  // routine:custom carries a */routines label -> status updates to closed, but session is NEVER archived!
  await svc.dispatchEvent('', ev('github.pr.closed', { fullRepo: 'acme/quack', number: 11, merged: false }, { id: 'close-11', at: Date.parse('2026-12-12T11:00:00.000Z') }));
  assert.equal(mock.map.get('feat:multi')?.state, 'archived');
  assert.equal(mock.map.get('feat:multi')?.expectedDeliverables?.[1]?.status, 'closed');
  assert.equal(mock.map.get('routine:custom')?.expectedDeliverables?.[0]?.status, 'closed');
  assert.equal(mock.map.get('routine:custom')?.state, 'idle', '*/routines/* labeled session is never auto-archived');
  assert.equal(mock.map.get('grouped:pr')?.expectedDeliverables?.[0]?.status, 'closed');
  assert.equal(mock.map.get('grouped:pr')?.state, 'idle', 'grouped deliverable-bearing session is spared on PR close');

  // Reopening PR #11 flips deliverable back to open (clearing deliveredAt) and unarchives feat:multi.
  await svc.dispatchEvent('', ev('github.pr.reopened', { fullRepo: 'acme/quack', number: 11 }, { id: 'reopen-11' }));
  assert.equal(mock.map.get('feat:multi')?.state, 'stopped');
  assert.equal(mock.map.get('feat:multi')?.expectedDeliverables?.[1]?.status, 'open');
  assert.equal(mock.map.get('feat:multi')?.expectedDeliverables?.[1]?.deliveredAt, undefined);

  // Closing issue #20 resolves deliverable and archives issue:multi; reopening restores it.
  await svc.dispatchEvent('', ev('github.issue.closed', { fullRepo: 'acme/quack', number: 20 }, { id: 'iss-close-20', at: Date.parse('2026-12-12T12:00:00.000Z') }));
  assert.equal(mock.map.get('issue:multi')?.state, 'archived');
  assert.equal(mock.map.get('issue:multi')?.expectedDeliverables?.[0]?.status, 'closed');
  assert.equal(mock.map.get('grouped:issue')?.expectedDeliverables?.[0]?.status, 'closed');
  assert.equal(mock.map.get('grouped:issue')?.state, 'stopped', 'grouped deliverable-bearing session is spared on issue close');

  await svc.dispatchEvent('', ev('github.issue.reopened', { fullRepo: 'acme/quack', number: 20 }, { id: 'iss-reopen-20' }));
  assert.equal(mock.map.get('issue:multi')?.state, 'stopped');
  assert.equal(mock.map.get('issue:multi')?.expectedDeliverables?.[0]?.status, 'open');
});

test('aiTriage defaults to false, never calls model when off, and only writes filtered labelSuggestions when opted in', async () => {
  assert.deepEqual(settingsProblems({ aiTriage: false }), []);
  assert.deepEqual(settingsProblems({ aiTriage: true }), []);
  assert.ok(settingsProblems({ aiTriage: 'yes' }).some((p) => p.includes('aiTriage')));
  const schemaField = manifest.configSchema?.find((f) => f.key === 'aiTriage');
  assert.equal(schemaField?.default, false);

  let modelCalls = 0;
  const mock = makeMockDistributor([
    {
      key: 'chat:1',
      state: 'idle',
      pinned: false,
      pendingAsks: 0,
      lastActivity: '2026-12-10T00:00:00Z',
      labels: [{ path: 'quack/prs', source: 'user', locked: true }],
      dismissedLabels: ['homelab'],
    },
  ]);
  const { api } = h.start({
    fetch: mock.doFetch,
    suggestLabels: async () => {
      modelCalls++;
      return [
        { path: 'quack/prs', reason: 'already present' },
        { path: 'homelab', reason: 'dismissed earlier' },
        { path: 'Quack/Docs', reason: 'mentions README updates' },
        { path: 'bad path!', reason: 'invalid' },
        { path: 'quack/ops', reason: 'mentions deploy' },
      ];
    },
  });

  // Default OFF: GET /triage returns false and POST /triage/suggest makes zero model calls.
  assert.deepEqual((await api('GET', '/triage')).json, { aiTriage: false });
  const offRes = await api<{ applied: boolean; skipped?: boolean }>('POST', '/triage/suggest', { sessionKey: 'chat:1' });
  assert.deepEqual([offRes.status, offRes.json.applied, offRes.json.skipped, modelCalls], [200, false, true, 0]);

  // Validation rejects non-boolean PUT /triage.
  assert.equal((await api('PUT', '/triage', { aiTriage: 'true' })).status, 400);

  // Opt IN: writes ONLY labelSuggestions (filtered), never mutates labels or archives.
  assert.deepEqual((await api('PUT', '/triage', { aiTriage: true })).json, { aiTriage: true });
  const onRes = await api<{ applied: boolean; suggestions: Array<{ path: string; reason: string }> }>('POST', '/triage/suggest', { sessionKey: 'chat:1' });
  assert.equal(onRes.status, 200);
  assert.equal(onRes.json.applied, true);
  assert.equal(modelCalls, 1);
  assert.deepEqual(mock.map.get('chat:1')?.labelSuggestions, [
    { path: 'quack/docs', reason: 'mentions README updates' },
    { path: 'quack/ops', reason: 'mentions deploy' },
  ]);
  assert.deepEqual(mock.map.get('chat:1')?.labels, [{ path: 'quack/prs', source: 'user', locked: true }]);
  assert.equal(mock.map.get('chat:1')?.state, 'idle');
});
