import { expect, test } from 'vitest';
import type { Session } from './api.ts';
import { look } from './kinds.ts';
import { rowOf, sessionQuery } from './sessions.ts';
import {
  archivableInBranch,
  buildSessionTree,
  customGroupsOf,
  deliverableLine,
  deliverableProgress,
  repoScopeOf,
  safeHttpUrl,
  staleOrganizableCount,
} from './sessionTree.ts';
import { sess } from './test-harness.ts';

const NOW = Date.parse('2026-12-31T20:00:00.000Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const row = (key: string, over: Partial<Session> = {}) => rowOf(sess(key, over) as Session, false);

test('sessionQuery encodes group and ignores client-only layout', () => {
  expect(sessionQuery('', { layout: 'recent' })).toBe('NOT state:archived');
  expect(sessionQuery('', { group: 'Web UI', layout: 'recent' })).toBe('NOT state:archived AND group:Web\\ UI');
  expect(sessionQuery('fix', { group: 'Web UI', agent: 'quack', view: 'archived' })).toBe(
    'state:archived AND group:Web\\ UI AND agent:quack AND fix*',
  );
});

test('buildSessionTree separates priority buckets and orders custom, repo, standing, and chats branches', () => {
  const rows = [
    row('home:main', { title: 'Home', pinned: true, lastActivity: ago(2) }),
    row('ui:pin-new', { title: 'Web UI lead', pinned: true, state: 'running', lastActivity: ago(1) }),
    row('ui:need', { title: 'Needs pick', pendingAsks: 1, lastActivity: ago(1) }),
    row('ui:run', { title: 'Working', state: 'running', lastActivity: ago(1) }),
    row('ui:g1', { title: 'Older group item', group: 'Homelab', lastActivity: ago(10) }),
    row('ui:g2', { title: 'Newer group item', group: 'Web UI', lastActivity: ago(2) }),
    row('github:fagerbergj/quack#2841', { title: 'Review PR', lastActivity: ago(3) }),
    row('impl:fagerbergj/quack#2842', { title: 'Implement tree', lastActivity: ago(4) }),
    row('test-audit:fagerbergj/lintdec', { title: 'Audit tests', lastActivity: ago(6) }),
    row('doc-audit:fagerbergj/games', { title: 'Audit docs', lastActivity: ago(8) }),
    row('code-hygiene:fagerbergj/quack', { title: 'Clean dead code', lastActivity: ago(5) }),
    row('dependabot-alert:fagerbergj/lintdec#7', { title: 'Bump dep', lastActivity: ago(7) }),
    row('briefing:morning', { title: 'Daily Briefing', lastActivity: ago(9) }),
    row('homelab:updates', { title: 'Homelab Updates', lastActivity: ago(11) }),
    row('maint:nightly', { title: 'Maintenance', lastActivity: ago(12) }),
    row('ui:chat1', { title: 'Loose chat', lastActivity: ago(13) }),
  ];

  const tree = buildSessionTree(rows);
  expect(tree.pinned.map((r) => r.key)).toEqual(['ui:pin-new', 'home:main']);
  expect(tree.needs.map((r) => r.key)).toEqual(['ui:need']);
  expect(tree.running.map((r) => r.key)).toEqual(['ui:run']);
  expect(tree.branches.map((b) => [b.kind, b.name, b.rows.length])).toEqual([
    ['custom', 'Web UI', 1],
    ['custom', 'Homelab', 1],
    ['repo', 'quack', 3],
    ['repo', 'lintdec', 2],
    ['repo', 'games', 1],
    ['standing', 'Routines', 3],
    ['chats', 'Chats', 1],
  ]);
  const quackBranch = tree.branches.find((b) => b.name === 'quack');
  expect(quackBranch?.rows.map((r) => r.key)).toEqual([
    'code-hygiene:fagerbergj/quack',
    'github:fagerbergj/quack#2841',
    'impl:fagerbergj/quack#2842',
  ]);
});

test('repo branches disambiguate owner/repo when two owners share a repo name', () => {
  const tree = buildSessionTree([
    row('github:alice/quack#1', { lastActivity: ago(1) }),
    row('impl:bob/quack#2', { lastActivity: ago(2) }),
    row('doc-audit:alice/unique', { lastActivity: ago(3) }),
  ]);
  expect(tree.branches.map((b) => b.name)).toEqual(['alice/quack', 'bob/quack', 'unique']);
  expect(repoScopeOf('dependabot-alert:org/repo#9')).toBe('org/repo');
  expect(repoScopeOf('maint:fagerbergj/lintdec')).toBe('fagerbergj/lintdec');
  expect(repoScopeOf('ui:plain')).toBeUndefined();
});

test('archivableInBranch excludes running, archived, pinned, pending-ask, and routine sessions', () => {
  const rows = [
    row('ui:ok', { state: 'stopped' }),
    row('ui:idle', { state: 'idle' }),
    row('ui:run', { state: 'running' }),
    row('ui:arch', { state: 'archived' }),
    row('ui:pin', { pinned: true }),
    row('ui:ask', { pendingAsks: 1 }),
    row('test-audit:fagerbergj/quack', { state: 'idle' }),
    row('maint:fagerbergj/lintdec', { state: 'stopped' }),
  ];
  expect(archivableInBranch(rows).map((r) => r.key)).toEqual(['ui:ok', 'ui:idle']);
});

test('deliverableProgress, deliverableLine, and look surface single-fact progress cleanly', () => {
  expect(deliverableProgress(row('ui:none'))).toBeUndefined();
  expect(deliverableLine(row('ui:empty', { expectedDeliverables: [] }))).toBeUndefined();

  const partial = row('ui:partial', {
    expectedDeliverables: [{ kind: 'mockup.html', deliveredAt: ago(1) }, { kind: 'github.pr' }],
  });
  expect(deliverableProgress(partial)).toEqual({ done: 1, total: 2 });
  expect(deliverableLine(partial)).toBe('1 of 2 delivered');
  expect(look(partial).line).toBe('1 of 2 delivered');

  const done = row('ui:done', {
    expectedDeliverables: [{ kind: 'github.pr', deliveredAt: ago(1) }],
  });
  expect(deliverableLine(done)).toBe('All delivered');
  expect(look(done).line).toBe('All delivered');

  // Waiting and running take precedence over deliverable progress.
  const waiting = row('ui:wait', {
    pendingAsks: 1,
    expectedDeliverables: [{ kind: 'github.pr' }],
  });
  expect(look(waiting).line).toBe('Waiting on you');
});

test('staleOrganizableCount counts only ungrouped, unpinned, non-standing idle threads older than 24h', () => {
  const rows = [
    row('ui:stale1', { lastActivity: ago(25) }),
    row('ui:stale2', { lastActivity: ago(48) }),
    row('ui:fresh', { lastActivity: ago(12) }),
    row('ui:grouped', { group: 'Web UI', lastActivity: ago(72) }),
    row('ui:pinned', { pinned: true, lastActivity: ago(72) }),
    row('briefing:morning', { lastActivity: ago(72) }),
    row('ui:running', { state: 'running', lastActivity: ago(72) }),
    row('ui:archived', { state: 'archived', lastActivity: ago(72) }),
    row('ui:asking', { pendingAsks: 1, lastActivity: ago(72) }),
  ];
  expect(staleOrganizableCount(rows, NOW)).toBe(2);
  expect(customGroupsOf(rows)).toEqual(['Web UI']);
});

test('safeHttpUrl allows only http and https URLs', () => {
  expect(safeHttpUrl('https://github.com/a/b/issues/1')).toBe('https://github.com/a/b/issues/1');
  expect(safeHttpUrl('http://localhost:3000/1')).toBe('http://localhost:3000/1');
  expect(safeHttpUrl('javascript:alert(1)')).toBeUndefined();
  expect(safeHttpUrl('not a url')).toBeUndefined();
  expect(safeHttpUrl(undefined)).toBeUndefined();
});
