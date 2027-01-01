import { expect, test } from 'vitest';
import type { Session } from './api.ts';
import { look } from './kinds.ts';
import { rowOf, sessionQuery } from './sessions.ts';
import {
  allLabelsOf,
  archivableInBranch,
  buildSessionTree,
  customGroupsOf,
  deliverableLine,
  deliverableProgress,
  effectiveLabelsOf,
  formatDeliverableRef,
  normalizeLabelPath,
  repoScopeOf,
  rowCueOf,
  safeHttpUrl,
  sortRunningRows,
  staleOrganizableCount,
  storedLabelsOf,
} from './sessionTree.ts';
import { sess } from './test-harness.ts';

const NOW = Date.parse('2026-12-31T20:00:00.000Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const row = (key: string, over: Partial<Session> = {}) => rowOf(sess(key, over) as Session, false);

test('sessionQuery encodes label and group while ignoring client-only layout and sort', () => {
  expect(sessionQuery('', { layout: 'recent', sort: 'title' })).toBe('NOT state:archived');
  expect(sessionQuery('', { label: 'quack/prs', sort: 'needs' })).toBe('NOT state:archived AND label:quack\\/prs');
  expect(sessionQuery('', { group: 'Web UI', layout: 'recent' })).toBe('NOT state:archived AND group:Web\\ UI');
  expect(sessionQuery('fix', { label: 'home-server/ops', group: 'Web UI', agent: 'quack', view: 'archived' })).toBe(
    'state:archived AND label:home\\-server\\/ops AND group:Web\\ UI AND agent:quack AND fix*',
  );
});

test('buildSessionTree enforces one-band precedence, multi-label duplication, fixed sub-layer order, and pinned routines', () => {
  const rows = [
    row('home:main', { title: 'Home', pinned: true, lastActivity: ago(1) }),
    row('ui:need', {
      title: 'Release notes approval',
      pendingAsks: 1,
      labels: [{ path: 'lintdec/prs', source: 'rule', rule: 'github PR tools' }],
      lastActivity: ago(2),
    }),
    row('ui:cross', {
      title: 'Cross-repo voice & ASR rollout',
      state: 'running',
      labels: [
        { path: 'quack/prs', source: 'rule', rule: 'github PR tools' },
        { path: 'home-server/prs', source: 'rule', rule: 'github PR tools' },
      ],
      lastActivity: ago(3),
    }),
    row('test-audit:fagerbergj/quack', {
      title: 'Weekly test suite audit',
      labels: [{ path: 'quack/routines', source: 'rule', rule: 'session key' }],
      lastActivity: ago(4),
    }),
    row('ui:chat-q', { title: 'Quack chat', labels: [{ path: 'quack/chats', source: 'user' }], lastActivity: ago(5) }),
    row('ui:ops-q', { title: 'Quack ops', labels: [{ path: 'quack/ops', source: 'user' }], lastActivity: ago(6) }),
    row('ui:audio-q', { title: 'Quack audio', labels: [{ path: 'quack/audio', source: 'user' }], lastActivity: ago(7) }),
    row('ui:mock-q', { title: 'Inbox UI mockup', labels: [{ path: 'quack/mockups', source: 'rule' }], lastActivity: ago(8) }),
    row('ui:rev-q', { title: 'Review PR #2903', labels: [{ path: 'quack/reviews', source: 'rule' }], lastActivity: ago(9) }),
    row('ui:iss-q', { title: 'Fix flaky reconnect', labels: [{ path: 'quack/issues', source: 'rule' }], lastActivity: ago(10) }),
    row('ui:direct-q', { title: 'Quack general note', labels: [{ path: 'quack', source: 'user' }], lastActivity: ago(11) }),
    row('ui:untagged', { title: 'Benchmark notes', lastActivity: ago(12) }),
  ];

  const tree = buildSessionTree(rows, 'activity');
  expect(tree.pinned.map((r) => r.key)).toEqual(['home:main']);
  expect(tree.needs.map((r) => r.key)).toEqual(['ui:need']);
  expect(tree.running.map((r) => r.key)).toEqual(['ui:cross']);
  expect(tree.untaggedCount).toBe(1);

  // In activity mode, scopes order by most recent activity descending with Other always last.
  expect(tree.scopes.map((s) => [s.id, s.name, s.distinctCount, s.hasNeeds])).toEqual([
    ['lintdec', 'lintdec', 1, true],
    ['home-server', 'home-server', 1, false],
    ['quack', 'quack', 9, false],
    ['untagged', 'Other', 1, false],
  ]);

  // Title mode orders scopes alphabetically, keeping Other last.
  expect(buildSessionTree(rows, 'title').scopes.map((s) => s.id)).toEqual(['home-server', 'lintdec', 'quack', 'untagged']);

  // Needs mode orders scopes with Needs you, then Running, then recency, keeping Other last.
  expect(buildSessionTree(rows, 'needs').scopes.map((s) => s.id)).toEqual(['lintdec', 'home-server', 'quack', 'untagged']);

  // Multi-label duplication puts ui:cross in both home-server/prs and quack/prs.
  const hs = tree.scopes.find((s) => s.id === 'home-server')!;
  expect(hs.children.map((l) => [l.segment, l.name, l.directRows.map((r) => r.key)])).toEqual([
    ['prs', 'Pull requests', ['ui:cross']],
  ]);

  const quack = tree.scopes.find((s) => s.id === 'quack')!;
  expect(quack.isRepo).toBe(true);
  expect(quack.pinnedRoutines.map((r) => r.key)).toEqual(['test-audit:fagerbergj/quack']);
  expect(quack.children.map((l) => [l.segment, l.name])).toEqual([
    ['prs', 'Pull requests'],
    ['issues', 'Issues'],
    ['reviews', 'Reviews'],
    ['mockups', 'Mockups & Docs'],
    ['ops', 'Ops'],
    ['audio', 'Audio'],
    ['general', 'General'],
    ['chats', 'Chats'],
  ]);
  expect(allLabelsOf(rows)).toContain('quack/prs');
  expect(allLabelsOf(rows)).toContain('home-server/prs');
});

test('buildSessionTree nests github/<repo>/{prs,issues,reviews,routines} recursively with smart repo/workstream sorting and isRepo flags', () => {
  const rows = [
    row('ui:lintdec-need', {
      title: 'Lintdec approval',
      pendingAsks: 1,
      labels: [{ path: 'github/lintdec/prs', source: 'rule' }],
      lastActivity: ago(4),
    }),
    row('ui:cross', {
      title: 'Cross-repo rollout',
      state: 'running',
      labels: [
        { path: 'github/quack/prs', source: 'rule' },
        { path: 'github/home-server/prs', source: 'rule' },
      ],
      lastActivity: ago(1),
    }),
    row('test-audit:fagerbergj/quack', {
      title: 'Weekly test suite audit',
      labels: [{ path: 'github/quack/routines', source: 'rule' }],
      lastActivity: ago(5),
    }),
    row('github:fagerbergj/quack#2903', {
      title: 'Review PR #2903',
      labels: [{ path: 'github/quack/reviews', source: 'rule' }],
      lastActivity: ago(3),
    }),
    row('impl:fagerbergj/quack#99', {
      title: 'Fix reconnect',
      labels: [{ path: 'github/quack/issues', source: 'rule' }],
      lastActivity: ago(6),
    }),
    row('ui:quack-direct', {
      title: 'Quack direct note',
      labels: [{ path: 'github/quack', source: 'user' }],
      lastActivity: ago(7),
    }),
    row('news:daily', {
      title: 'Daily news',
      labels: [{ path: 'news/routines', source: 'rule' }],
      lastActivity: ago(2),
    }),
  ];

  const byActivity = buildSessionTree(rows, 'activity');
  expect(byActivity.scopes.map((s) => [s.id, s.depth, s.isRepo, s.distinctCount, s.hasNeeds])).toEqual([
    ['github', 0, false, 6, true],
    ['news', 0, false, 1, false],
  ]);

  const ghActivity = byActivity.scopes[0]!;
  expect(ghActivity.children.map((c) => [c.id, c.name, c.depth, c.isRepo, c.distinctCount])).toEqual([
    ['github/home-server', 'home-server', 1, true, 1],
    ['github/quack', 'quack', 1, true, 5],
    ['github/lintdec', 'lintdec', 1, true, 1],
  ]);

  // Needs-first sorts repo children inside github by hasNeeds -> hasRunning -> recency; title sorts A-Z.
  const ghNeeds = buildSessionTree(rows, 'needs').scopes[0]!;
  expect(ghNeeds.children.map((c) => c.segment)).toEqual(['lintdec', 'home-server', 'quack']);

  const ghTitle = buildSessionTree(rows, 'title').scopes[0]!;
  expect(ghTitle.children.map((c) => c.segment)).toEqual(['home-server', 'lintdec', 'quack']);

  // Inside github/quack: routines pin at the top, workstreams follow SUB_ORDER, direct rows fold into General, and depth=2 nodes have isRepo=false.
  const quack = ghActivity.children.find((c) => c.id === 'github/quack')!;
  expect(quack.pinnedRoutines.map((r) => r.key)).toEqual(['test-audit:fagerbergj/quack']);
  expect(quack.directRows).toEqual([]);
  expect(quack.children.map((c) => [c.id, c.name, c.depth, c.isRepo])).toEqual([
    ['github/quack/prs', 'Pull requests', 2, false],
    ['github/quack/issues', 'Issues', 2, false],
    ['github/quack/reviews', 'Reviews', 2, false],
    ['github/quack/general', 'General', 2, false],
  ]);
  expect(quack.children[0]!.directRows.map((r) => r.key)).toEqual(['ui:cross']);
  expect(byActivity.scopes[1]!.pinnedRoutines.map((r) => r.key)).toEqual(['news:daily']);
});

test('sort modes order rows by activity, needs-first, and title while keeping pinned leads first', () => {
  const rows = [
    row('ui:idle-new', { title: 'Bravo idle', labels: [{ path: 'quack/issues', source: 'user' }], lastActivity: ago(1) }),
    row('ui:fail', {
      title: 'Alpha failed',
      labels: [{ path: 'quack/issues', source: 'user' }],
      lastActivity: ago(5),
      lastRun: { outcome: 'failed', endedAt: ago(5), failedSteps: [{ step: 'test', error: 'boom' }] },
    }),
    row('ui:run', { title: 'Delta running', state: 'running', labels: [{ path: 'quack/issues', source: 'user' }], lastActivity: ago(4) }),
    row('ui:need', { title: 'Charlie needs', pendingAsks: 1, labels: [{ path: 'quack/issues', source: 'user' }], lastActivity: ago(6) }),
    row('ui:pin', { title: 'Zulu pinned', pinned: true, labels: [{ path: 'quack/issues', source: 'user' }], lastActivity: ago(9) }),
  ];

  const byActivity = buildSessionTree(rows, 'activity').scopes[0]!.children[0]!.directRows.map((r) => r.key);
  expect(byActivity).toEqual(['ui:pin', 'ui:idle-new', 'ui:run', 'ui:fail', 'ui:need']);

  const byNeeds = buildSessionTree(rows, 'needs').scopes[0]!.children[0]!.directRows.map((r) => r.key);
  expect(byNeeds).toEqual(['ui:pin', 'ui:need', 'ui:run', 'ui:fail', 'ui:idle-new']);

  const byTitle = buildSessionTree(rows, 'title').scopes[0]!.children[0]!.directRows.map((r) => r.key);
  expect(byTitle).toEqual(['ui:pin', 'ui:fail', 'ui:idle-new', 'ui:need', 'ui:run']);
});

test('legacy sessions without labels fall back to group, github/<repo>/*, extension namespace, or Other', () => {
  const rows = [
    row('github:alice/quack#1', { lastActivity: ago(1) }),
    row('impl:bob/quack#2', { lastActivity: ago(2) }),
    row('test-audit:alice/unique', { lastActivity: ago(3) }),
    row('ui:grouped', { group: 'Web UI', lastActivity: ago(4) }),
    row('mockups:composer-redesign', { lastActivity: ago(4.5) }),
    row('research:inbox-label-ux', { lastActivity: ago(4.6) }),
    row('news:curator', { lastActivity: ago(4.7) }),
    row('homelab:updates', { lastActivity: ago(4.8) }),
    row('ui:explicit-empty', { group: 'Web UI', labels: [], lastActivity: ago(5) }),
    row('ui:plain', { lastActivity: ago(6) }),
  ];
  const tree = buildSessionTree(rows);
  // Activity order puts most recently active scopes first, Other always last; github groups repos under depth 0 isRepo=false.
  expect(tree.scopes.map((s) => [s.id, s.name, s.isRepo])).toEqual([
    ['github', 'github', false],
    ['web-ui', 'web-ui', false],
    ['mockups', 'mockups', false],
    ['research', 'research', false],
    ['news', 'news', false],
    ['homelab', 'homelab', false],
    ['untagged', 'Other', false],
  ]);
  const gh = tree.scopes.find((s) => s.id === 'github')!;
  expect(gh.children.map((c) => [c.id, c.name, c.isRepo])).toEqual([
    ['github/alice.quack', 'alice.quack', true],
    ['github/bob.quack', 'bob.quack', true],
    ['github/unique', 'unique', true],
  ]);
  expect(gh.children[0]?.children[0]?.segment).toBe('reviews');
  expect(gh.children[1]?.children[0]?.segment).toBe('issues');
  expect(gh.children[2]?.pinnedRoutines.map((r) => r.key)).toEqual(['test-audit:alice/unique']);
  expect(tree.scopes.find((s) => s.id === 'news')?.pinnedRoutines.map((r) => r.key)).toEqual(['news:curator']);
  expect(tree.scopes.find((s) => s.id === 'homelab')?.pinnedRoutines.map((r) => r.key)).toEqual(['homelab:updates']);
  expect(tree.scopes.find((s) => s.id === 'mockups')?.directRows.map((r) => r.key)).toEqual(['mockups:composer-redesign']);
  expect(tree.scopes.find((s) => s.id === 'research')?.directRows.map((r) => r.key)).toEqual(['research:inbox-label-ux']);
  expect(tree.scopes.find((s) => s.id === 'untagged')?.directRows.map((r) => r.key)).toEqual(['ui:explicit-empty', 'ui:plain']);
  expect(effectiveLabelsOf(row('github:fagerbergj/quack#9'))).toEqual(['github/quack/reviews']);
  expect(effectiveLabelsOf(row('mockups:acme/quack:inbox'))).toEqual(['mockups/quack']);
  expect(effectiveLabelsOf(row('sentry:quack-backend#42'))).toEqual(['sentry/quack-backend']);
  expect(effectiveLabelsOf(row('sentry:triage'))).toEqual(['sentry']);
  expect(effectiveLabelsOf(row('playtest:quackstorm'))).toEqual(['playtest']);
  expect(effectiveLabelsOf(row('computer-use:demo'))).toEqual(['computer-use']);
  expect(effectiveLabelsOf(row('dep-adopt:fagerbergj/quack'))).toEqual(['github/quack/routines']);
  expect(repoScopeOf('dependabot-alert:org/repo#9')).toBe('org/repo');
  expect(repoScopeOf('dep-adopt:fagerbergj/quack')).toBe('fagerbergj/quack');
  expect(repoScopeOf('maint:fagerbergj/lintdec')).toBe('fagerbergj/lintdec');
  expect(repoScopeOf('ui:plain')).toBeUndefined();
});

test('archivableInBranch excludes running, archived, pinned, pending-ask, standing, and routine-labeled sessions', () => {
  const rows = [
    row('ui:ok', { state: 'stopped' }),
    row('ui:idle', { state: 'idle' }),
    row('ui:run', { state: 'running' }),
    row('ui:arch', { state: 'archived' }),
    row('ui:pin', { pinned: true }),
    row('ui:ask', { pendingAsks: 1 }),
    row('test-audit:fagerbergj/quack', { state: 'idle' }),
    row('dep-adopt:fagerbergj/quack', { state: 'idle' }),
    row('ui:routine-lbl', { state: 'idle', labels: [{ path: 'quack/routines', source: 'rule' }] }),
  ];
  expect(archivableInBranch(rows).map((r) => r.key)).toEqual(['ui:ok', 'ui:idle']);
});

test('deliverableProgress, deliverableLine, formatDeliverableRef, and rowCueOf surface single-fact status cleanly', () => {
  expect(deliverableProgress(row('ui:none'))).toBeUndefined();
  expect(deliverableLine(row('ui:empty', { expectedDeliverables: [] }))).toBeUndefined();

  const partial = row('ui:partial', {
    expectedDeliverables: [{ kind: 'mockup.html', deliveredAt: ago(1) }, { kind: 'github.pr' }],
  });
  expect(deliverableProgress(partial)).toEqual({ done: 1, total: 2 });
  expect(deliverableLine(partial)).toBe('1 of 2 delivered');
  expect(look(partial).line).toBe('1 of 2 delivered');
  expect(rowCueOf(partial, '1 of 2 delivered')).toBeUndefined();

  const multiPr = row('ui:cross', {
    labels: [{ path: 'quack/prs', source: 'rule' }, { path: 'home-server/prs', source: 'rule' }],
    expectedDeliverables: [
      { kind: 'github.pr', ref: 'fagerbergj/quack#2880', status: 'merged' },
      { kind: 'github.pr', ref: 'fagerbergj/home-server#412', status: 'open' },
    ],
  });
  expect(deliverableLine(multiPr)).toBe('1 of 2 PRs merged');
  expect(rowCueOf(multiPr, '1 of 2 PRs merged')).toBe('+1');
  expect(rowCueOf(multiPr, '1 of 2 PRs merged', 'quack')).toBe('+ home-server');
  expect(formatDeliverableRef(multiPr.expectedDeliverables![0]!)).toBe('PR #2880');

  const multiGithubPr = row('ui:gh-cross', {
    labels: [{ path: 'github/quack/prs', source: 'rule' }, { path: 'github/home-server/prs', source: 'rule' }],
  });
  expect(rowCueOf(multiGithubPr, 'Running')).toBe('+1');
  expect(rowCueOf(multiGithubPr, 'Running', 'github/quack')).toBe('+ home-server');
  expect(rowCueOf(multiGithubPr, 'Running', 'github/quack/prs')).toBe('+ home-server');
  expect(rowCueOf(multiGithubPr, 'Running', 'github/home-server/prs')).toBe('+ quack');
  expect(rowCueOf(row('ui:gh-single', { labels: [{ path: 'github/quack/prs', source: 'rule' }] }), 'Running')).toBe('quack');
  expect(rowCueOf(row('ui:gh-same-repo', {
    labels: [{ path: 'github/quack/prs', source: 'rule' }, { path: 'github/quack/issues', source: 'rule' }],
  }), 'Running', 'github/quack/prs')).toBeUndefined();

  const done = row('ui:done', {
    expectedDeliverables: [{ kind: 'github.pr', deliveredAt: ago(1) }],
  });
  expect(deliverableLine(done)).toBe('All delivered');
  expect(look(done).line).toBe('All delivered');

  expect(deliverableLine(row('ui:pr-merged', { expectedDeliverables: [{ kind: 'github.pr', status: 'merged' }] }))).toBe('PR merged');
  expect(deliverableLine(row('ui:pr-closed', { expectedDeliverables: [{ kind: 'github.pr', status: 'closed' }] }))).toBe('PR closed');
  expect(deliverableLine(row('ui:pr-open', { expectedDeliverables: [{ kind: 'github.pr', status: 'open' }] }))).toBeUndefined();
  expect(deliverableLine(row('ui:pr-delivered', { expectedDeliverables: [{ kind: 'github.pr', status: 'delivered' }] }))).toBe('All delivered');
  expect(deliverableLine(row('ui:prs-all-merged', {
    expectedDeliverables: [{ kind: 'github.pr', status: 'merged' }, { kind: 'github.pr', status: 'merged' }],
  }))).toBe('All PRs merged');
  expect(deliverableLine(row('ui:prs-mixed-done', {
    expectedDeliverables: [{ kind: 'github.pr', status: 'merged' }, { kind: 'github.pr', status: 'closed' }],
  }))).toBe('All delivered');
  expect(deliverableLine(row('ui:prs-mixed-partial', {
    expectedDeliverables: [{ kind: 'github.pr', status: 'merged' }, { kind: 'github.pr', status: 'closed' }, { kind: 'github.pr', status: 'open' }],
  }))).toBe('2 of 3 delivered');

  const waiting = row('ui:wait', {
    pendingAsks: 1,
    expectedDeliverables: [{ kind: 'github.pr', ref: 'fagerbergj/lintdec#1042', status: 'open' }],
  });
  expect(look(waiting).line).toBe('Waiting on you');
  expect(rowCueOf(waiting, 'Waiting on you')).toBe('PR #1042');
});

test('staleOrganizableCount, normalizeLabelPath, and safeHttpUrl enforce hygiene rules', () => {
  const rows = [
    row('ui:stale1', { lastActivity: ago(25) }),
    row('ui:stale2', { lastActivity: ago(48) }),
    row('ui:fresh', { lastActivity: ago(12) }),
    row('ui:grouped', { group: 'Web UI', lastActivity: ago(72) }),
    row('ui:labeled', { labels: [{ path: 'quack/prs', source: 'rule' }], lastActivity: ago(72) }),
    row('ui:pinned', { pinned: true, lastActivity: ago(72) }),
    row('briefing:morning', { lastActivity: ago(72) }),
    row('ui:running', { state: 'running', lastActivity: ago(72) }),
    row('ui:archived', { state: 'archived', lastActivity: ago(72) }),
    row('ui:asking', { pendingAsks: 1, lastActivity: ago(72) }),
  ];
  expect(staleOrganizableCount(rows, NOW)).toBe(2);
  expect(customGroupsOf(rows)).toEqual(['Web UI']);

  expect(normalizeLabelPath('  Quack//PRs/ ')).toBe('quack/prs');
  expect(normalizeLabelPath('bad label!')).toBeUndefined();
  expect(safeHttpUrl('https://github.com/a/b/issues/1')).toBe('https://github.com/a/b/issues/1');
  expect(safeHttpUrl('http://localhost:3000/1')).toBe('http://localhost:3000/1');
  expect(safeHttpUrl('javascript:alert(1)')).toBeUndefined();
  expect(safeHttpUrl('not a url')).toBeUndefined();
  expect(safeHttpUrl(undefined)).toBeUndefined();
});

test('storedLabelsOf returns only stored row.labels and ancestor prefixes, excluding legacy group/repo fallbacks', () => {
  const rows = [
    row('ui:legacy-group', { group: 'Web UI' }),
    row('github:fagerbergj/lintdec#5', {}),
    row('ui:stored', { labels: [{ path: 'quack/prs', source: 'rule' }, { path: 'home-server/ops/gpu', source: 'user' }] }),
  ];
  expect(storedLabelsOf(rows)).toEqual(['home-server', 'home-server/ops', 'home-server/ops/gpu', 'quack', 'quack/prs']);
  expect(storedLabelsOf([row('ui:legacy-group', { group: 'Web UI' })])).toEqual([]);
});

test('running sessions stay stably ordered by createdAt (and key tie-break) regardless of lastActivity churn or queue state', () => {
  const initial = [
    row('impl:fagerbergj/games#61', { title: 'Quackstorm', state: 'running', createdAt: ago(4), lastActivity: ago(0.5) }),
    row('impl:fagerbergj/games#63', { title: 'Battleship', state: 'running', createdAt: ago(2), lastActivity: ago(2), waiting: { since: NOW, ahead: 1, provider: 'local' } }),
    row('impl:fagerbergj/games#62', { title: 'Kings Corner', state: 'running', createdAt: ago(2), lastActivity: ago(1) }),
    row('impl:fagerbergj/games#64', { title: 'Blackjack', state: 'running', createdAt: ago(1), lastActivity: ago(1) }),
  ];
  const expected = [
    'impl:fagerbergj/games#64',
    'impl:fagerbergj/games#62',
    'impl:fagerbergj/games#63',
    'impl:fagerbergj/games#61',
  ];
  expect(buildSessionTree(initial, 'activity').running.map((r) => r.key)).toEqual(expected);
  expect(buildSessionTree(initial, 'needs').running.map((r) => r.key)).toEqual(expected);

  // Flipping lastActivity and waiting states on a subsequent refresh must not reorder Running rows.
  const refreshed = [
    row('impl:fagerbergj/games#61', { title: 'Quackstorm', state: 'running', createdAt: ago(4), lastActivity: ago(0.01), waiting: { since: NOW, ahead: 0, provider: 'local' } }),
    row('impl:fagerbergj/games#63', { title: 'Battleship', state: 'running', createdAt: ago(2), lastActivity: ago(0.02) }),
    row('impl:fagerbergj/games#62', { title: 'Kings Corner', state: 'running', createdAt: ago(2), lastActivity: ago(0.5) }),
    row('impl:fagerbergj/games#64', { title: 'Blackjack', state: 'running', createdAt: ago(1), lastActivity: ago(0.9) }),
  ];
  expect(buildSessionTree(refreshed, 'activity').running.map((r) => r.key)).toEqual(expected);
  expect(sortRunningRows(refreshed, 'title').map((r) => r.key)).toEqual([
    'impl:fagerbergj/games#63',
    'impl:fagerbergj/games#64',
    'impl:fagerbergj/games#62',
    'impl:fagerbergj/games#61',
  ]);
});

test('sleeper sessions organize into sleeper > Season X > Week Y with numeric sorting and legacy Sleeper group migration', () => {
  const rows = [
    row('sleeper:1356407594683482112:17:trends', {
      group: 'Sleeper — Week 17',
      createdAt: '2026-12-29T09:30:04.470Z',
      lastActivity: '2027-01-01T09:31:13.764Z',
    }),
    row('sleeper:1356407594683482112:18:lineup', {
      createdAt: '2027-01-03T12:00:00.000Z',
      lastActivity: '2027-01-03T12:05:00.000Z',
    }),
    row('sleeper:1356407594683482112:9:waivers', {
      createdAt: '2026-11-03T12:00:00.000Z',
      lastActivity: '2026-11-03T12:05:00.000Z',
    }),
    row('sleeper:1356407594683482112:2:digest', {
      createdAt: '2026-09-15T12:00:00.000Z',
      lastActivity: '2026-09-15T12:05:00.000Z',
    }),
    row('sleeper:999999:1:lineup', {
      labels: [{ path: 'sleeper/season-2027/week-1', source: 'rule' }],
      createdAt: '2027-09-09T12:00:00.000Z',
      lastActivity: '2027-09-09T12:05:00.000Z',
    }),
    row('sleeper:1356407594683482112:15:retro', {
      group: 'Playoffs',
      createdAt: '2026-12-16T12:00:00.000Z',
      lastActivity: '2026-12-16T12:05:00.000Z',
    }),
  ];

  const tree = buildSessionTree(rows, 'activity');
  const sleeperScope = tree.scopes.find((s) => s.id === 'sleeper');
  expect(sleeperScope).toBeDefined();
  expect(sleeperScope!.isRepo).toBe(false);
  expect(sleeperScope!.distinctCount).toBe(5);
  // Custom non-Sleeper user group on an unlabeled Sleeper session is still respected.
  expect(tree.scopes.some((s) => s.id === 'playoffs')).toBe(true);
  expect(tree.scopes.some((s) => s.id === 'sleeper-week-17')).toBe(false);

  // Seasons sort newest first in activity mode; weeks sort numerically descending (18, 17, 9, 2 — not lexicographic).
  expect(sleeperScope!.children.map((c) => [c.id, c.name, c.depth, c.isRepo])).toEqual([
    ['sleeper/season-2027', 'Season 2027', 1, false],
    ['sleeper/season-2026', 'Season 2026', 1, false],
  ]);
  const s2026 = sleeperScope!.children.find((c) => c.id === 'sleeper/season-2026')!;
  expect(s2026.children.map((c) => [c.id, c.name, c.depth, c.isRepo])).toEqual([
    ['sleeper/season-2026/week-18', 'Week 18', 2, false],
    ['sleeper/season-2026/week-17', 'Week 17', 2, false],
    ['sleeper/season-2026/week-9', 'Week 9', 2, false],
    ['sleeper/season-2026/week-2', 'Week 2', 2, false],
  ]);

  // Title mode sorts seasons and weeks numerically ascending (2, 9, 17, 18).
  const byTitle = buildSessionTree(rows, 'title').scopes.find((s) => s.id === 'sleeper')!;
  expect(byTitle.children.map((c) => c.name)).toEqual(['Season 2026', 'Season 2027']);
  expect(byTitle.children[0]!.children.map((c) => c.name)).toEqual(['Week 2', 'Week 9', 'Week 17', 'Week 18']);
});
