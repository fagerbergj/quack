import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { extractSession, sessionExclusionReason, type ExportedSession } from '../src/extract.ts';

const user = (content: string, opts: { ts?: number; timestamp?: number } = {}) => ({
  kind: 'pi.user',
  ...(opts.ts !== undefined && { ts: opts.ts }),
  model: [{ role: 'user', content, ...(opts.timestamp !== undefined && { timestamp: opts.timestamp }) }],
});
const assistant = (content: unknown) => ({ kind: 'pi.assistant', model: [{ role: 'assistant', content }] });
const toolRes = (toolName: string, content: unknown, opts: { ts?: number; isError?: boolean } = {}) => ({
  kind: 'pi.tool-result',
  ...(opts.ts !== undefined && { ts: opts.ts }),
  model: [{ role: 'toolResult', toolName, ...(opts.isError !== undefined && { isError: opts.isError }), content }],
});

describe('extractSession hygiene & deterministic filtering', () => {
  test('excludes ineligible agents, running sessions, and dogfood/smoke/canary keys', () => {
    for (const [s, want] of [
      [{ key: 'pr:123', agent: 'reviewer', state: 'stopped' }, 'ineligible_agent'],
      [{ key: 'contracts:1', agent: 'contracts', state: 'stopped' }, 'ineligible_agent'],
      [{ key: 'x:1', agent: '', state: 'stopped' }, 'ineligible_agent'],
      [{ key: 'home:main', agent: 'quack', state: 'running' }, 'running'],
      [{ key: 'dogfood:42', agent: 'quack', state: 'stopped' }, 'excluded_key'],
      [{ key: 'smoke-check', agent: 'researcher', state: 'stopped' }, 'excluded_key'],
      [{ key: 'canary:probe-1', agent: 'quack', state: 'stopped' }, 'excluded_key'],
      [{ key: 'home:dogfood-1', agent: 'quack', state: 'stopped' }, 'excluded_key'],
      [{ key: 'ui:trace-check-9', agent: 'quack', state: 'stopped' }, 'excluded_key'],
      [{ key: 'home:main', agent: 'quack', state: 'stopped' }, undefined],
    ] as const) {
      assert.equal(sessionExclusionReason(s), want, s.key);
    }
  });

  test('supports custom eligible agent allowlist override', () => {
    const custom = new Set(['custom-agent']);
    assert.equal(sessionExclusionReason({ key: 'custom:1', agent: 'custom-agent', state: 'stopped' }, custom), undefined);
    assert.equal(sessionExclusionReason({ key: 'home:main', agent: 'quack', state: 'stopped' }, custom), 'ineligible_agent');
  });

  test('filters pings, system notices, short messages, >4000 char blobs, and sleeper cron triggers', () => {
    const quackExport: ExportedSession = {
      session: { key: 'home:main', agent: 'quack', title: 'Home', lastActivity: '2026-11-20T12:00:00Z' },
      transcript: [
        ...[
          'Reply with just: ok', 'Say ready.', 'This is a scratch session for testing.', 'In one sentence and without searching, what is 2+2?',
          'A session you started ended: Research task (key research:1), succeeded.', '[system] Reminder: session resumed after restart.',
          'too short msg', 'a'.repeat(4001), 'Let us check our 24U rack cable drop lengths and uplink plan from https://example.com/rack-guide.',
        ].map((c) => user(c)),
        assistant('Assistant replies should not be indexed as owner turns.'),
      ],
    };

    const res = extractSession(quackExport);
    assert.equal(res.eligible, true);
    assert.deepEqual([res.chunks.length, res.chunks[0]!.sourceKind, res.chunks[0]!.artifactKind], [1, 'session', null]);
    assert.match(res.chunks[0]!.text, /24U rack cable drop lengths/);
    assert.equal(res.chunks[0]!.context, 'Assistant replies should not be indexed as owner turns.');
    assert.deepEqual(res.chunks[0]!.urls, ['https://example.com/rack-guide']);

    const sRes = extractSession({
      session: { key: 'sleeper:lineup:w9', agent: 'sleeper-lineup', title: 'Week 9 Lineup', lastActivity: '2026-11-05T15:00:00Z' },
      transcript: [
        user('Run lineup for league 12345 week 9 with full news.'),
        user('{"league_id":"12345","week":9}'),
        user('Should I start Chuba Hubbard or Bucky Irving at RB2 in week 9?'),
      ],
    });
    assert.equal(sRes.eligible, true);
    assert.equal(sRes.chunks.length, 1);
    assert.match(sRes.chunks[0]!.text, /Chuba Hubbard or Bucky Irving/);
  });

  test('preserves per-turn timestamps and captures bounded paired assistant context', () => {
    const longReply = 'Detailed assistant troubleshooting guidance for the network switch. '.repeat(35);
    const res = extractSession({
      session: { key: 'home:main', agent: 'quack', title: 'Home', lastActivity: '2026-11-30T10:00:00Z' },
      transcript: [
        user('In September we chose the SG3218XP-M2 switch for the closet rack.', { timestamp: Date.parse('2026-09-14T08:30:00Z') }),
        assistant([{ type: 'toolCall', id: 'tc1' }]),
        toolRes('list_sessions', 'ok'),
        assistant([{ type: 'text', text: longReply }]),
        user('In October we switched the router plan to OPNsense on an N100 box.', { ts: Date.parse('2026-10-03T18:00:00Z') }),
        assistant('Noted: OPNsense on the N100 box with dual 2.5G NICs.'),
        user('Follow-up turn without a turn timestamp falls back to session date.'),
      ],
    });
    assert.equal(res.eligible, true);
    assert.equal(res.chunks.length, 3);
    assert.equal(res.chunks[0]!.date, '2026-09-14');
    assert.ok(res.chunks[0]!.context.length > 0 && res.chunks[0]!.context.length <= 1500);
    assert.match(res.chunks[0]!.context, /Detailed assistant troubleshooting guidance/);
    assert.deepEqual([res.chunks[1]!.date, res.chunks[1]!.context], ['2026-10-03', 'Noted: OPNsense on the N100 box with dual 2.5G NICs.']);
    assert.deepEqual([res.chunks[2]!.date, res.chunks[2]!.context], ['2026-11-30', '']);
  });
});

describe('extractSession artifact extraction', () => {
  test('research.report indexes latest passed version only, chunks by headings <=1500 chars, hydrates [sN] URLs, drops unfetched inline URLs, and keeps [repo:...]', () => {
    const longPara = 'Deterministic static analysis signal details for code quality metrics. '.repeat(35);
    const res = extractSession({
      session: { key: 'research:slop', agent: 'researcher', title: 'Code Slop Signals', lastActivity: '2026-11-24T01:00:00Z' },
      transcript: [
        toolRes('web_fetch', [{ type: 'text', text: '[s1] https://example.org/cyclomatic\n\nBody text...' }]),
        toolRes('web_fetch', [{ type: 'text', text: '[s2] https://example.org/duplication\n\nBody text...' }]),
        toolRes('web_fetch', [{ type: 'text', text: '[s3] https://docs.example.org/tangles\n\nBody text...' }]),
      ],
      artifacts: [
        { kind: 'research.report', version: 1, sealedAt: Date.parse('2026-11-23T10:00:00Z'), verdict: { passed: true }, content: '## Summary\nOlder version 1 report content that should be superseded by version 2.' },
        {
          kind: 'research.report', version: 2, sealedAt: Date.parse('2026-11-24T00:30:00Z'), verdict: { passed: true },
          content: `## Summary\nMeasure complexity, duplication, and dead exports deterministically [s1] and inspect [repo:fagerbergj/quack#tools/sloplint.ts].\n\n## Findings\nClone detection catches copy-paste drift [s2] alongside https://docs.example.org/tangles and unchecked https://unfetched.example/hallucinated.\n\n${longPara}`,
        },
        { kind: 'research.report', version: 3, sealedAt: Date.parse('2026-11-24T00:45:00Z'), verdict: { passed: false }, content: '## Summary\nUnpassed failed draft version 3 must NEVER be indexed.' },
      ],
    });

    assert.equal(res.eligible, true);
    assert.ok(res.chunks.length >= 2);
    assert.ok(res.chunks.every((c) => c.sourceKind === 'artifact' && c.artifactKind === 'research.report' && c.text.length <= 1500));
    assert.ok(res.chunks.every((c) => !c.text.includes('Older version 1') && !c.text.includes('failed draft version 3')));

    const summary = res.chunks.find((c) => c.heading === 'Summary')!;
    assert.deepEqual([summary.date, summary.urls], ['2026-11-24', ['https://example.org/cyclomatic']]);
    assert.match(summary.text, /\[repo:fagerbergj\/quack#tools\/sloplint\.ts\]/);

    const findings = res.chunks.find((c) => c.heading === 'Findings' && c.urls.length > 0)!;
    assert.deepEqual(findings.urls, ['https://example.org/duplication', 'https://docs.example.org/tangles']);
    assert.ok(!res.chunks.some((c) => c.urls.includes('https://unfetched.example/hallucinated')));
  });

  test('remarkable.transcript indexes latest version and sleeper.cards indexes latest passed version compactly', () => {
    const rm = extractSession({
      session: { key: 'rm:home-server', agent: 'remarkable-ingest', title: 'Home Server Note', lastActivity: '2026-11-10T00:00:00Z' },
      artifacts: [
        { kind: 'remarkable.transcript', version: 1, sealedAt: Date.parse('2026-11-09T00:00:00Z'), content: '# Old\nOld drive notes from earlier scan.' },
        { kind: 'remarkable.transcript', version: 2, sealedAt: Date.parse('2026-11-10T00:00:00Z'), content: '# Current Drives\nSeagate 4TB and WD Black NVMe.\n\n## Upgrade Plan\nLSI 9300-16i HBA with four 28TB drives in RAID 10.' },
      ],
    });
    assert.equal(rm.eligible, true);
    assert.deepEqual([rm.chunks.length, rm.chunks[0]!.artifactKind, rm.chunks[1]!.heading], [2, 'remarkable.transcript', 'Upgrade Plan']);
    assert.match(rm.chunks[1]!.text, /9300-16i/);

    const rmJson = extractSession({
      session: { key: 'remarkable:nb-1', agent: 'remarkable-ingest', title: 'Rack Plan', lastActivity: '2026-11-11T00:00:00Z' },
      artifacts: [{
        kind: 'remarkable.transcript', version: 1, sealedAt: Date.parse('2026-11-11T00:00:00Z'),
        content: JSON.stringify({
          kind: 'remarkable.transcript', document: { id: 'nb-1', name: 'Rack Plan', version: 'v1' }, topic: 'Home Networking',
          pages: [
            { page: 1, text: '# Switches\nUse SG3218XP-M2 for the 2.5G PoE drops.\n\n## Uplinks\nRun 10G DAC to the router.' },
            { page: 2, text: 'Label every patch panel port before mounting the UPS.' },
          ],
        }),
      }],
    });
    assert.equal(rmJson.eligible, true);
    assert.deepEqual(rmJson.chunks.map((c) => c.heading), ['Home Networking · Page 1 · Switches', 'Home Networking · Page 1 · Uplinks', 'Home Networking · Page 2']);
    assert.match(rmJson.chunks[0]!.text, /SG3218XP-M2/);
    assert.doesNotMatch(rmJson.chunks[0]!.text, /"pages"|\\"kind\\"/);
    assert.match(rmJson.chunks[2]!.text, /patch panel port/);

    const sl = extractSession({
      session: { key: 'sleeper:waivers:w10', agent: 'sleeper-waivers', title: 'Week 10 Waivers', lastActivity: '2026-11-12T00:00:00Z' },
      artifacts: [
        {
          kind: 'sleeper.cards', version: 1, sealedAt: Date.parse('2026-11-12T00:00:00Z'), verdict: { passed: true },
          content: JSON.stringify({ kind: 'waivers', league: 'Dynasty League', week: 10, team: 'Ducks', summary: 'Target Tyrone Tracy as priority RB add this week.', candidates: [{ rank: 1, player: { name: 'Tyrone Tracy' }, drop: { player: { name: 'Bench WR' } }, why: 'Lead back snap share climbed to 72%.' }] }),
        },
        { kind: 'sleeper.cards', version: 2, sealedAt: Date.parse('2026-11-12T01:00:00Z'), verdict: { passed: false }, content: JSON.stringify({ kind: 'waivers', summary: 'Failed draft should be skipped.' }) },
      ],
    });
    assert.equal(sl.eligible, true);
    assert.deepEqual([sl.chunks.length, sl.chunks[0]!.artifactKind], [1, 'sleeper.cards']);
    assert.ok(sl.chunks[0]!.text.length <= 1500);
    assert.match(sl.chunks[0]!.text, /Tyrone Tracy/);
    assert.doesNotMatch(sl.chunks[0]!.text, /Failed draft/);
  });

  test('extracts tool_result chunks for action tools and all isError results while skipping non-error file dumps', () => {
    const sharedPrefix = 'x'.repeat(210);
    const res = extractSession({
      session: { key: 'github:acme/app#42', agent: 'quack', title: 'Review #42', lastActivity: '2026-12-22T12:00:00Z' },
      transcript: [
        toolRes('read', 'export const status = 402; // source file content should be skipped', { ts: Date.parse('2026-12-22T11:00:00Z'), isError: false }),
        toolRes('read_session', 'Full session transcript dump that should be skipped on non-error calls', { ts: Date.parse('2026-12-22T11:00:30Z'), isError: false }),
        toolRes('read', 'ENOENT: no such file or directory, open repo/missing.ts', { ts: Date.parse('2026-12-22T11:01:00Z'), isError: true }),
        toolRes('bash', `${sharedPrefix} build A passed`, { ts: Date.parse('2026-12-22T11:02:00Z'), isError: false }),
        toolRes('bash', `${sharedPrefix} build B passed`, { ts: Date.parse('2026-12-22T11:02:30Z'), isError: false }),
        toolRes('web_search', 'Exa API returned 402 Payment Required: insufficient credits', { ts: Date.parse('2026-12-22T11:03:00Z'), isError: true }),
        toolRes('web_search', 'Exa API returned 402 Payment Required: insufficient credits', { ts: Date.parse('2026-12-22T11:04:00Z'), isError: true }),
      ],
    });
    assert.equal(res.eligible, true);
    const toolChunks = res.chunks.filter((c) => c.sourceKind === 'tool_result');
    assert.equal(toolChunks.length, 4, 'skips non-error read/read_session, keeps distinct >200-char outputs, and dedupes exact repeats');
    assert.deepEqual([toolChunks[0]!.heading, toolChunks[0]!.artifactKind, toolChunks[1]!.heading, toolChunks[2]!.heading], ['Tool read [error]', 'read', 'Tool web_search [error]', 'Tool bash']);
    assert.match(toolChunks[2]!.text, /build A passed/);
    assert.match(toolChunks[3]!.text, /build B passed/);
  });

  test('hydrates research.report citations from browser_fetch and browser_interact and skips non-error dumps while keeping errors', () => {
    const res = extractSession({
      session: { key: 'research:spa', agent: 'researcher', title: 'SPA Docs', lastActivity: '2026-12-30T01:00:00Z' },
      transcript: [
        toolRes('browser_fetch', [{ type: 'text', text: '[s1] https://spa.example/guide\n\nRendered SPA documentation content that should not become a tool_result chunk.' }], { isError: false }),
        toolRes('browser_interact', [{ type: 'text', text: '[s2] https://spa.example/guide?tab=api\n\nInteractive tab output that should also not become a tool_result chunk.' }], { isError: false }),
        toolRes('browser_fetch', 'Browser fetch failed (HTTP 502): upstream timeout', { isError: true }),
        toolRes('browser_interact', 'Browser interact failed (HTTP 502): Crawl4AI /execute_js is disabled', { isError: true }),
      ],
      artifacts: [
        {
          kind: 'research.report', version: 1, sealedAt: Date.parse('2026-12-30T00:30:00Z'), verdict: { passed: true },
          content: '## Summary\nThe SPA guide explains setup [s1] and interactive tabs [s2].',
        },
      ],
    });
    assert.equal(res.eligible, true);
    const summary = res.chunks.find((c) => c.sourceKind === 'artifact' && c.heading === 'Summary')!;
    assert.deepEqual(summary.urls, ['https://spa.example/guide', 'https://spa.example/guide?tab=api']);

    const toolChunks = res.chunks.filter((c) => c.sourceKind === 'tool_result');
    assert.equal(toolChunks.length, 2);
    assert.equal(toolChunks[0]!.heading, 'Tool browser_fetch [error]');
    assert.match(toolChunks[0]!.text, /HTTP 502/);
    assert.equal(toolChunks[1]!.heading, 'Tool browser_interact [error]');
    assert.match(toolChunks[1]!.text, /execute_js/);
  });
});
