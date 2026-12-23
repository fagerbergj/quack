import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { extractSession, sessionExclusionReason, type ExportedSession } from '../src/extract.ts';

describe('extractSession hygiene & deterministic filtering', () => {
  test('excludes ineligible agents, running sessions, and dogfood/smoke/canary keys', () => {
    assert.equal(sessionExclusionReason({ key: 'pr:123', agent: 'reviewer', state: 'stopped' }), 'ineligible_agent');
    assert.equal(sessionExclusionReason({ key: 'contracts:1', agent: 'contracts', state: 'stopped' }), 'ineligible_agent');
    assert.equal(sessionExclusionReason({ key: 'x:1', agent: '', state: 'stopped' }), 'ineligible_agent');
    assert.equal(sessionExclusionReason({ key: 'home:main', agent: 'quack', state: 'running' }), 'running');
    assert.equal(sessionExclusionReason({ key: 'dogfood:42', agent: 'quack', state: 'stopped' }), 'excluded_key');
    assert.equal(sessionExclusionReason({ key: 'smoke-check', agent: 'researcher', state: 'stopped' }), 'excluded_key');
    assert.equal(sessionExclusionReason({ key: 'canary:probe-1', agent: 'quack', state: 'stopped' }), 'excluded_key');
    assert.equal(sessionExclusionReason({ key: 'home:dogfood-1', agent: 'quack', state: 'stopped' }), 'excluded_key');
    assert.equal(sessionExclusionReason({ key: 'ui:trace-check-9', agent: 'quack', state: 'stopped' }), 'excluded_key');
    assert.equal(sessionExclusionReason({ key: 'home:main', agent: 'quack', state: 'stopped' }), undefined);
  });

  test('supports custom eligible agent allowlist override', () => {
    const custom = new Set(['custom-agent']);
    assert.equal(sessionExclusionReason({ key: 'custom:1', agent: 'custom-agent', state: 'stopped' }, custom), undefined);
    assert.equal(sessionExclusionReason({ key: 'home:main', agent: 'quack', state: 'stopped' }, custom), 'ineligible_agent');
  });

  test('filters pings, system notices, short messages, >4000 char blobs, and sleeper cron triggers', () => {
    const bigBlob = 'a'.repeat(4001);
    const quackExport: ExportedSession = {
      session: { key: 'home:main', agent: 'quack', title: 'Home', lastActivity: '2026-11-20T12:00:00Z' },
      transcript: [
        { kind: 'pi.user', model: [{ role: 'user', content: 'Reply with just: ok' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'Say ready.' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'This is a scratch session for testing.' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'In one sentence and without searching, what is 2+2?' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'A session you started ended: Research task (key research:1), succeeded.' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: '[system] Reminder: session resumed after restart.' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'too short msg' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: bigBlob }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'Let us check our 24U rack cable drop lengths and uplink plan from https://example.com/rack-guide.' }] },
        { kind: 'pi.assistant', model: [{ role: 'assistant', content: 'Assistant replies should not be indexed as owner turns.' }] },
      ],
    };

    const res = extractSession(quackExport);
    assert.equal(res.eligible, true);
    assert.equal(res.chunks.length, 1);
    assert.equal(res.chunks[0]!.sourceKind, 'session');
    assert.equal(res.chunks[0]!.artifactKind, null);
    assert.match(res.chunks[0]!.text, /24U rack cable drop lengths/);
    assert.equal(res.chunks[0]!.context, 'Assistant replies should not be indexed as owner turns.');
    assert.deepEqual(res.chunks[0]!.urls, ['https://example.com/rack-guide']);

    const sleeperExport: ExportedSession = {
      session: { key: 'sleeper:lineup:w9', agent: 'sleeper-lineup', title: 'Week 9 Lineup', lastActivity: '2026-11-05T15:00:00Z' },
      transcript: [
        { kind: 'pi.user', model: [{ role: 'user', content: 'Run lineup for league 12345 week 9 with full news.' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: '{"league_id":"12345","week":9}' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'Should I start Chuba Hubbard or Bucky Irving at RB2 in week 9?' }] },
      ],
    };
    const sRes = extractSession(sleeperExport);
    assert.equal(sRes.eligible, true);
    assert.equal(sRes.chunks.length, 1);
    assert.match(sRes.chunks[0]!.text, /Chuba Hubbard or Bucky Irving/);
  });

  test('preserves per-turn timestamps and captures bounded paired assistant context', () => {
    const longReply = 'Detailed assistant troubleshooting guidance for the network switch. '.repeat(35);
    const exported: ExportedSession = {
      session: { key: 'home:main', agent: 'quack', title: 'Home', lastActivity: '2026-11-30T10:00:00Z' },
      transcript: [
        {
          kind: 'pi.user',
          model: [{ role: 'user', content: 'In September we chose the SG3218XP-M2 switch for the closet rack.', timestamp: Date.parse('2026-09-14T08:30:00Z') }],
        },
        {
          kind: 'pi.assistant',
          model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'tc1' }] }],
        },
        {
          kind: 'pi.tool-result',
          model: [{ role: 'toolResult', toolName: 'list_sessions', content: 'ok' }],
        },
        {
          kind: 'pi.assistant',
          model: [{ role: 'assistant', content: [{ type: 'text', text: longReply }] }],
        },
        {
          kind: 'pi.user',
          ts: Date.parse('2026-10-03T18:00:00Z'),
          model: [{ role: 'user', content: 'In October we switched the router plan to OPNsense on an N100 box.' }],
        },
        {
          kind: 'pi.assistant',
          model: [{ role: 'assistant', content: 'Noted: OPNsense on the N100 box with dual 2.5G NICs.' }],
        },
        {
          kind: 'pi.user',
          model: [{ role: 'user', content: 'Follow-up turn without a turn timestamp falls back to session date.' }],
        },
      ],
    };

    const res = extractSession(exported);
    assert.equal(res.eligible, true);
    assert.equal(res.chunks.length, 3);
    assert.equal(res.chunks[0]!.date, '2026-09-14');
    assert.ok(res.chunks[0]!.context.length > 0 && res.chunks[0]!.context.length <= 1500);
    assert.match(res.chunks[0]!.context, /Detailed assistant troubleshooting guidance/);
    assert.equal(res.chunks[1]!.date, '2026-10-03');
    assert.equal(res.chunks[1]!.context, 'Noted: OPNsense on the N100 box with dual 2.5G NICs.');
    assert.equal(res.chunks[2]!.date, '2026-11-30');
    assert.equal(res.chunks[2]!.context, '');
  });
});

describe('extractSession artifact extraction', () => {
  test('research.report indexes latest passed version only, chunks by headings <=1500 chars, hydrates [sN] URLs, drops unfetched inline URLs, and keeps [repo:...]', () => {
    const longPara = 'Deterministic static analysis signal details for code quality metrics. '.repeat(35);
    const exported: ExportedSession = {
      session: { key: 'research:slop', agent: 'researcher', title: 'Code Slop Signals', lastActivity: '2026-11-24T01:00:00Z' },
      transcript: [
        {
          kind: 'pi.tool-result',
          model: [{ role: 'toolResult', toolName: 'web_fetch', content: [{ type: 'text', text: '[s1] https://example.org/cyclomatic\n\nBody text...' }] }],
        },
        {
          kind: 'pi.tool-result',
          model: [{ role: 'toolResult', toolName: 'web_fetch', content: [{ type: 'text', text: '[s2] https://example.org/duplication\n\nBody text...' }] }],
        },
        {
          kind: 'pi.tool-result',
          model: [{ role: 'toolResult', toolName: 'web_fetch', content: [{ type: 'text', text: '[s3] https://docs.example.org/tangles\n\nBody text...' }] }],
        },
      ],
      artifacts: [
        {
          kind: 'research.report',
          version: 1,
          sealedAt: Date.parse('2026-11-23T10:00:00Z'),
          verdict: { passed: true },
          content: '## Summary\nOlder version 1 report content that should be superseded by version 2.',
        },
        {
          kind: 'research.report',
          version: 2,
          sealedAt: Date.parse('2026-11-24T00:30:00Z'),
          verdict: { passed: true },
          content: [
            '## Summary',
            'Measure complexity, duplication, and dead exports deterministically [s1] and inspect [repo:fagerbergj/quack#tools/sloplint.ts].',
            '',
            '## Findings',
            `Clone detection catches copy-paste drift [s2] alongside https://docs.example.org/tangles and unchecked https://unfetched.example/hallucinated.\n\n${longPara}`,
          ].join('\n'),
        },
        {
          kind: 'research.report',
          version: 3,
          sealedAt: Date.parse('2026-11-24T00:45:00Z'),
          verdict: { passed: false },
          content: '## Summary\nUnpassed failed draft version 3 must NEVER be indexed.',
        },
      ],
    };

    const res = extractSession(exported);
    assert.equal(res.eligible, true);
    assert.ok(res.chunks.length >= 2);
    assert.ok(res.chunks.every((c) => c.sourceKind === 'artifact' && c.artifactKind === 'research.report'));
    assert.ok(res.chunks.every((c) => c.text.length <= 1500));
    assert.ok(res.chunks.every((c) => !c.text.includes('Older version 1') && !c.text.includes('failed draft version 3')));

    const summary = res.chunks.find((c) => c.heading === 'Summary');
    assert.ok(summary);
    assert.equal(summary.date, '2026-11-24');
    assert.deepEqual(summary.urls, ['https://example.org/cyclomatic']);
    assert.match(summary.text, /\[repo:fagerbergj\/quack#tools\/sloplint\.ts\]/);

    const findings = res.chunks.find((c) => c.heading === 'Findings' && c.urls.length > 0);
    assert.ok(findings);
    assert.deepEqual(findings.urls, ['https://example.org/duplication', 'https://docs.example.org/tangles']);
    assert.ok(!res.chunks.some((c) => c.urls.includes('https://unfetched.example/hallucinated')));
  });

  test('remarkable.transcript indexes latest version and sleeper.cards indexes latest passed version compactly', () => {
    const rmExport: ExportedSession = {
      session: { key: 'rm:home-server', agent: 'remarkable-ingest', title: 'Home Server Note', lastActivity: '2026-11-10T00:00:00Z' },
      artifacts: [
        { kind: 'remarkable.transcript', version: 1, sealedAt: Date.parse('2026-11-09T00:00:00Z'), content: '# Old\nOld drive notes from earlier scan.' },
        { kind: 'remarkable.transcript', version: 2, sealedAt: Date.parse('2026-11-10T00:00:00Z'), content: '# Current Drives\nSeagate 4TB and WD Black NVMe.\n\n## Upgrade Plan\nLSI 9300-16i HBA with four 28TB drives in RAID 10.' },
      ],
    };
    const rm = extractSession(rmExport);
    assert.equal(rm.eligible, true);
    assert.equal(rm.chunks.length, 2);
    assert.equal(rm.chunks[0]!.artifactKind, 'remarkable.transcript');
    assert.equal(rm.chunks[1]!.heading, 'Upgrade Plan');
    assert.match(rm.chunks[1]!.text, /9300-16i/);

    const rmJsonExport: ExportedSession = {
      session: { key: 'remarkable:nb-1', agent: 'remarkable-ingest', title: 'Rack Plan', lastActivity: '2026-11-11T00:00:00Z' },
      artifacts: [
        {
          kind: 'remarkable.transcript',
          version: 1,
          sealedAt: Date.parse('2026-11-11T00:00:00Z'),
          content: JSON.stringify({
            kind: 'remarkable.transcript',
            document: { id: 'nb-1', name: 'Rack Plan', version: 'v1' },
            topic: 'Home Networking',
            pages: [
              { page: 1, text: '# Switches\nUse SG3218XP-M2 for the 2.5G PoE drops.\n\n## Uplinks\nRun 10G DAC to the router.' },
              { page: 2, text: 'Label every patch panel port before mounting the UPS.' },
            ],
          }),
        },
      ],
    };
    const rmJson = extractSession(rmJsonExport);
    assert.equal(rmJson.eligible, true);
    assert.equal(rmJson.chunks.length, 3);
    assert.equal(rmJson.chunks[0]!.heading, 'Home Networking · Page 1 · Switches');
    assert.match(rmJson.chunks[0]!.text, /SG3218XP-M2/);
    assert.doesNotMatch(rmJson.chunks[0]!.text, /"pages"|\\"kind\\"/);
    assert.equal(rmJson.chunks[1]!.heading, 'Home Networking · Page 1 · Uplinks');
    assert.equal(rmJson.chunks[2]!.heading, 'Home Networking · Page 2');
    assert.match(rmJson.chunks[2]!.text, /patch panel port/);

    const sleeperExport: ExportedSession = {
      session: { key: 'sleeper:waivers:w10', agent: 'sleeper-waivers', title: 'Week 10 Waivers', lastActivity: '2026-11-12T00:00:00Z' },
      artifacts: [
        {
          kind: 'sleeper.cards',
          version: 1,
          sealedAt: Date.parse('2026-11-12T00:00:00Z'),
          verdict: { passed: true },
          content: JSON.stringify({
            kind: 'waivers',
            league: 'Dynasty League',
            week: 10,
            team: 'Ducks',
            summary: 'Target Tyrone Tracy as priority RB add this week.',
            candidates: [
              { rank: 1, player: { name: 'Tyrone Tracy' }, drop: { player: { name: 'Bench WR' } }, why: 'Lead back snap share climbed to 72%.' },
            ],
          }),
        },
        {
          kind: 'sleeper.cards',
          version: 2,
          sealedAt: Date.parse('2026-11-12T01:00:00Z'),
          verdict: { passed: false },
          content: JSON.stringify({ kind: 'waivers', summary: 'Failed draft should be skipped.' }),
        },
      ],
    };
    const sl = extractSession(sleeperExport);
    assert.equal(sl.eligible, true);
    assert.equal(sl.chunks.length, 1);
    assert.equal(sl.chunks[0]!.artifactKind, 'sleeper.cards');
    assert.ok(sl.chunks[0]!.text.length <= 1500);
    assert.match(sl.chunks[0]!.text, /Tyrone Tracy/);
    assert.doesNotMatch(sl.chunks[0]!.text, /Failed draft/);
  });

  test('extracts tool_result chunks for action tools and all isError results while skipping non-error file dumps', () => {
    const sharedPrefix = 'x'.repeat(210);
    const exported: ExportedSession = {
      session: { key: 'github:acme/app#42', agent: 'quack', title: 'Review #42', lastActivity: '2026-12-22T12:00:00Z' },
      transcript: [
        { kind: 'pi.tool-result', ts: Date.parse('2026-12-22T11:00:00Z'), model: [{ role: 'toolResult', toolName: 'read', isError: false, content: 'export const status = 402; // source file content should be skipped' }] },
        { kind: 'pi.tool-result', ts: Date.parse('2026-12-22T11:00:30Z'), model: [{ role: 'toolResult', toolName: 'read_session', isError: false, content: 'Full session transcript dump that should be skipped on non-error calls' }] },
        { kind: 'pi.tool-result', ts: Date.parse('2026-12-22T11:01:00Z'), model: [{ role: 'toolResult', toolName: 'read', isError: true, content: 'ENOENT: no such file or directory, open repo/missing.ts' }] },
        { kind: 'pi.tool-result', ts: Date.parse('2026-12-22T11:02:00Z'), model: [{ role: 'toolResult', toolName: 'bash', isError: false, content: `${sharedPrefix} build A passed` }] },
        { kind: 'pi.tool-result', ts: Date.parse('2026-12-22T11:02:30Z'), model: [{ role: 'toolResult', toolName: 'bash', isError: false, content: `${sharedPrefix} build B passed` }] },
        { kind: 'pi.tool-result', ts: Date.parse('2026-12-22T11:03:00Z'), model: [{ role: 'toolResult', toolName: 'web_search', isError: true, content: 'Exa API returned 402 Payment Required: insufficient credits' }] },
        { kind: 'pi.tool-result', ts: Date.parse('2026-12-22T11:04:00Z'), model: [{ role: 'toolResult', toolName: 'web_search', isError: true, content: 'Exa API returned 402 Payment Required: insufficient credits' }] },
      ],
    };
    const res = extractSession(exported);
    assert.equal(res.eligible, true);
    const toolChunks = res.chunks.filter((c) => c.sourceKind === 'tool_result');
    assert.equal(toolChunks.length, 4, 'skips non-error read/read_session, keeps distinct >200-char outputs, and dedupes exact repeats');
    assert.equal(toolChunks[0]!.heading, 'Tool read [error]');
    assert.equal(toolChunks[0]!.artifactKind, 'read');
    assert.equal(toolChunks[1]!.heading, 'Tool web_search [error]');
    assert.equal(toolChunks[2]!.heading, 'Tool bash');
    assert.match(toolChunks[2]!.text, /build A passed/);
    assert.match(toolChunks[3]!.text, /build B passed/);
  });
});
