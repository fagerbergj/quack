import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { createCatalog, eventsRoute, fileJournal, sqliteCatalog } from '@quack/catalog';
import { inProcessFetch, sealContent, type ArtifactKind, type SealedArtifact } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import {
  artifactTitle,
  currentEvents,
  deriveInputTitle,
  readStream,
  revisions,
  sessionFacts,
  startLifecycleSender,
  TITLE_MAX,
  type SessionFacts,
} from '../src/index.ts';
import { fauxSession } from './helpers.ts';

const dirs = tempDirs();
const cleanups: Array<() => Promise<unknown>> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); dirs.cleanup(); });

const baseFacts: SessionFacts = { agent: 'quack', version: 2, createdAt: Date.parse('2026-11-06T09:00:00Z') };
const emptySpend = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, at: 0 };

const sealed = (kind: string, content: string, over: Partial<SealedArtifact> = {}): SealedArtifact => ({
  kind,
  version: 1,
  hash: 'h',
  content,
  sealedAt: 100,
  verdict: null,
  ...over,
});

const titleEventsOf = (
  facts: SessionFacts,
  opts: { set?: { title: string | null; changes: number; at: number }; artifacts?: Record<string, { versions: SealedArtifact[] }> } = {},
) =>
  currentEvents('root-1', facts, {
    runs: [],
    spend: emptySpend,
    spentMicros: 0n,
    ...(opts.set && { title: opts.set }),
    ...(opts.artifacts && { artifacts: { kinds: opts.artifacts } }),
  })
    .filter((e) => e.type === 'title.set')
    .map((e) => [e.id, e.at, e.data.title]);

test('deriveInputTitle strips skill and research boilerplate, capitalizes continuations, and preserves normal prompts', () => {
  assert.equal(deriveInputTitle('   \n\t  '), undefined);
  assert.equal(
    deriveInputTitle('Load the research skill. Research primary sources on Postgres MVCC.'),
    'Research primary sources on Postgres MVCC.',
  );
  assert.equal(
    deriveInputTitle('Load the research skill and investigate Postgres vacuum freeze behavior'),
    'Investigate Postgres vacuum freeze behavior',
  );
  assert.equal(
    deriveInputTitle("Use the daily-briefing skill to prepare today's morning briefing"),
    "Prepare today's morning briefing",
  );
  assert.equal(
    deriveInputTitle('Run deep research (use your research skill) on how SQLite WAL checkpoints work'),
    'How SQLite WAL checkpoints work',
  );
  assert.equal(
    deriveInputTitle('Run deep research (use your research skill): compare DuckDB and ClickHouse'),
    'Compare DuckDB and ClickHouse',
  );
  assert.equal(
    deriveInputTitle('Load the `research` skill. Run deep research on local LLM quantization'),
    'Local LLM quantization',
  );
  assert.equal(deriveInputTitle('Load the research skill'), 'Load the research skill');
  assert.equal(deriveInputTitle('Load the research skill.'), 'Load the research skill.');
  assert.equal(deriveInputTitle('Run deep research (use your research skill)'), 'Run deep research (use your research skill)');
  assert.equal(deriveInputTitle('fix: handle null in parser'), 'fix: handle null in parser');
  assert.equal(deriveInputTitle('Why is\n  the sky\tblue?'), 'Why is the sky blue?');
  const long = `Load the research skill and ${'a'.repeat(200)}`;
  assert.equal(deriveInputTitle(long)?.length, TITLE_MAX);
  assert.ok(deriveInputTitle(long)?.startsWith('Aaaa'));
});

test('artifactTitle extracts titles from HTML, JSON, Markdown H1, and research.report summaries', () => {
  assert.deepEqual(
    artifactTitle({
      kinds: {
        'mockup.html': {
          versions: [sealed('mockup.html', '<!doctype html><html><head><title>Inbox &amp; Triage &#39;26 &lt;v2&gt; &quot;Beta&quot;</title></head><body>Hi</body></html>', { sealedAt: 500 })],
        },
      },
    }),
    { kind: 'mockup.html', version: 1, sealedAt: 500, title: `Inbox & Triage '26 <v2> "Beta"` },
  );

  assert.equal(
    artifactTitle({
      kinds: {
        'mockup.html': {
          versions: [sealed('mockup.html', '<!doctype html><html><head><title>Document</title></head><body>Hi</body></html>')],
        },
        'ui.mockup': {
          versions: [sealed('ui.mockup', '<html><head><title>Mockup</title></head><body>Hi</body></html>')],
        },
      },
    }),
    undefined,
  );

  assert.equal(
    artifactTitle({ kinds: { 'contract.spec': { versions: [sealed('contract.spec', JSON.stringify({ title: 'Sleeper schedule API' }))] } } })?.title,
    'Sleeper schedule API',
  );
  assert.equal(
    artifactTitle({ kinds: { 'custom.item': { versions: [sealed('custom.item', JSON.stringify({ name: 'Quarterly budget' }))] } } })?.title,
    'Quarterly budget',
  );
  assert.equal(
    artifactTitle({ kinds: { 'playtest.report': { versions: [sealed('playtest.report', JSON.stringify({ game: 'Terraforming Mars' }))] } } })?.title,
    'Playtest: Terraforming Mars',
  );

  const md = [
    '```html',
    '<title>Ignored code sample</title>',
    '# Ignored comment in code fence',
    '```',
    '# Summary',
    '# Report',
    '# Postgres MVCC Architecture [s1]',
    '## Findings',
  ].join('\n');
  assert.equal(
    artifactTitle({ kinds: { 'implementation.plan': { versions: [sealed('implementation.plan', md)] } } })?.title,
    'Postgres MVCC Architecture',
  );

  const researchNoH1 = [
    '## Summary',
    'PostgreSQL 16.4 outperforms SQLite by 2.5x on concurrent writes [s1]. See full benchmarks in the findings below.',
    '',
    '## Assumptions',
    'Local NVMe SSD.',
  ].join('\n');
  assert.equal(
    artifactTitle({
      kinds: {
        'research.report': {
          versions: [sealed('research.report', researchNoH1, { summary: 'PostgreSQL 16.4 outperforms SQLite by 2.5x on concurrent writes. See full bench…' })],
        },
      },
    })?.title,
    'PostgreSQL 16.4 outperforms SQLite by 2.5x on concurrent writes.',
  );

  const longSummary = [
    '## Summary',
    'Modern speculative decoding methods combine lightweight draft models with tree verification to accelerate long-context decoding across multi-GPU inference clusters.',
  ].join('\n');
  const cut = artifactTitle({ kinds: { 'research.report': { versions: [sealed('research.report', longSummary)] } } })?.title;
  assert.ok(cut && cut.length <= 90 && cut.endsWith('…'));
  assert.equal(cut, 'Modern speculative decoding methods combine lightweight draft models with tree…');

  assert.equal(
    artifactTitle({
      kinds: {
        'research.report': {
          versions: [sealed('research.report', '## Summary\nLong body text here.', { summary: 'Short explicit summary' })],
        },
      },
    })?.title,
    'Short explicit summary',
  );

  const nestedFenceMd = [
    '````markdown',
    '```',
    '# Ignored inside outer fence',
    '```',
    '````',
    '# Real Title',
  ].join('\n');
  assert.equal(
    artifactTitle({ kinds: { 'implementation.plan': { versions: [sealed('implementation.plan', nestedFenceMd)] } } })?.title,
    'Real Title',
  );

  const nestedFenceSummary = [
    '## Summary',
    '````markdown',
    '```',
    'Ignored inside outer fence.',
    '```',
    '````',
    'Real summary sentence.',
  ].join('\n');
  assert.equal(
    artifactTitle({ kinds: { 'research.report': { versions: [sealed('research.report', nestedFenceSummary)] } } })?.title,
    'Real summary sentence.',
  );

  assert.equal(
    artifactTitle({
      kinds: {
        'github.review': {
          versions: [sealed('github.review', '## Takeaway\nLooks good.\n## Verdict\napprove\n## Findings\nNone.', { summary: 'Approve · no findings' })],
        },
      },
    }),
    undefined,
  );
});

test('artifactTitle picks the most recently sealed artifact that yields a valid title and breaks ties deterministically', () => {
  const artifacts = {
    kinds: {
      'research.report': {
        versions: [
          sealed('research.report', '# Older draft', { version: 1, sealedAt: 100 }),
          sealed('research.report', '# Newer report title', { version: 2, sealedAt: 200 }),
        ],
      },
      'github.review': {
        versions: [sealed('github.review', '## Takeaway\nNo H1 here', { version: 1, sealedAt: 300, summary: 'Approve · no findings' })],
      },
    },
  };
  assert.deepEqual(artifactTitle(artifacts), {
    kind: 'research.report',
    version: 2,
    sealedAt: 200,
    title: 'Newer report title',
  });

  const tieA = artifactTitle({
    kinds: {
      'b.doc': { versions: [sealed('b.doc', '# Second kind', { sealedAt: 500 })] },
      'a.doc': { versions: [sealed('a.doc', '# First kind', { sealedAt: 500 })] },
    },
  });
  const tieB = artifactTitle({
    kinds: {
      'a.doc': { versions: [sealed('a.doc', '# First kind', { sealedAt: 500 })] },
      'b.doc': { versions: [sealed('b.doc', '# Second kind', { sealedAt: 500 })] },
    },
  });
  assert.deepEqual(tieA, tieB);
  assert.equal(tieA?.title, 'First kind');
});

test('titleEvents precedence: set.title > recordedTitle > artifactTitle > cleaned firstInput, and replay is deterministic', () => {
  const art = { 'research.report': { versions: [sealed('research.report', '# Local LLM Benchmarks', { version: 2, sealedAt: 500 })] } };

  assert.deepEqual(
    titleEventsOf({ ...baseFacts, title: 'Daily Inbox Triage', titleSource: 'recorded' }, {
      set: { title: 'Extension Title', changes: 1, at: 700 },
      artifacts: art,
    }),
    [['title:1', new Date(700).toISOString(), 'Extension Title']],
  );

  assert.deepEqual(
    titleEventsOf({ ...baseFacts, title: 'Daily Inbox Triage', titleSource: 'recorded' }, { artifacts: art }),
    [['title', new Date(baseFacts.createdAt).toISOString(), 'Daily Inbox Triage']],
  );

  assert.deepEqual(
    titleEventsOf({ ...baseFacts, title: 'Caller Provided Title' }, { artifacts: art }),
    [['title', new Date(baseFacts.createdAt).toISOString(), 'Caller Provided Title']],
  );

  assert.deepEqual(
    titleEventsOf({ ...baseFacts, title: 'Investigate local LLMs', titleSource: 'input' }, { artifacts: art }),
    [['title:artifact:research.report:2', new Date(500).toISOString(), 'Local LLM Benchmarks']],
  );

  assert.deepEqual(
    titleEventsOf({ ...baseFacts, title: 'Investigate local LLMs', titleSource: 'input' }),
    [['title', new Date(baseFacts.createdAt).toISOString(), 'Investigate local LLMs']],
  );

  assert.deepEqual(
    titleEventsOf({ ...baseFacts, standing: true }, { artifacts: art }),
    [],
  );

  // Input -> artifact title -> untitled artifact revision emits a fresh fallback event id so catalog reverts, and replays dedupe.
  const inputFacts: SessionFacts = { ...baseFacts, title: 'Investigate local LLMs', titleSource: 'input' };
  const stream = { events: [] as ReturnType<typeof revisions>, signatures: {} as Record<string, string>, acked: 0, runs: [] };
  const apply = (artifacts?: Record<string, { versions: SealedArtifact[] }>) => {
    const events = currentEvents('r', inputFacts, {
      runs: [],
      spend: emptySpend,
      spentMicros: 0n,
      ...(artifacts && { artifacts: { kinds: artifacts } }),
    });
    const fresh = revisions(stream, events);
    for (const e of fresh) {
      stream.events.push(e);
      stream.signatures[e.id] = JSON.stringify([e.type, e.at, e.data]);
    }
    return fresh.filter((e) => e.type === 'title.set').map((e) => [e.id, e.at, e.data.title]);
  };
  assert.deepEqual(apply(), [['title', new Date(baseFacts.createdAt).toISOString(), 'Investigate local LLMs']]);
  const v1 = sealed('implementation.plan', '# Local LLM Plan', { version: 1, sealedAt: 500 });
  assert.deepEqual(apply({ 'implementation.plan': { versions: [v1] } }), [
    ['title:artifact:implementation.plan:1', new Date(500).toISOString(), 'Local LLM Plan'],
  ]);
  const v2 = sealed('implementation.plan', '## Goal\nNo H1 heading in revision.', { version: 2, sealedAt: 600 });
  assert.deepEqual(apply({ 'implementation.plan': { versions: [v1, v2] } }), [
    ['title:fallback:implementation.plan:2:600', new Date(600).toISOString(), 'Investigate local LLMs'],
  ]);
  assert.deepEqual(apply({ 'implementation.plan': { versions: [v1, v2] } }), [], 'replaying the untitled revision dedupes');
});

test('sealing a research.report replaces a boilerplate first-message title, preserves manual renames, and replays cleanly', async () => {
  const dir = dirs.make('quack-naming-');
  const key = 'research:naming-e2e';
  await writeFile(join(dir, 'agent'), 'quack');
  await writeFile(join(dir, 'session-key'), key);
  await writeFile(join(dir, 'created'), String(baseFacts.createdAt));

  const reportKind: ArtifactKind = { kind: 'research.report', path: '' };
  const sealReport = defineTool({
    name: 'seal_report',
    description: 'seals a report',
    parameters: obj({ content: str() }, { open: true }),
    replay: 'safe',
    execute: async (args, api, c) => {
      await sealContent(api, reportKind, args.content, c);
      return { output: [{ type: 'text', text: 'sealed' }] };
    },
  });

  const { session } = await fauxSession({
    dir,
    responses: [
      fauxAssistantMessage(
        fauxToolCall('seal_report', { content: '# SQLite WAL Internals\n\n## Summary\nWAL enables concurrent reads.\n## Assumptions\nNone.\n## Findings\n- Readers do not block writers.' }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Done.'),
      fauxAssistantMessage(
        fauxToolCall('seal_report', { content: '# SQLite WAL Internals (Revised)\n\n## Summary\nWAL enables concurrent reads.\n## Assumptions\nNone.\n## Findings\n- Readers do not block writers.' }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Updated.'),
    ],
    extensions: [defineExtension({ name: 'test-report', tools: [sealReport] })],
  });
  cleanups.push(() => session.close());

  const store = sqliteCatalog(join(dir, 'catalog.sqlite'), { currency: 'USD' });
  const catalog = createCatalog({ store, journal: fileJournal(join(dir, 'journal')), log: () => {} });
  const route = eventsRoute(catalog);
  const fetcher = inProcessFetch(async (req, res) => { if (!(await route(req, res, key))) res.writeHead(404).end(); });

  const sender = await startLifecycleSender(session, {
    url: 'http://distributor',
    token: 't',
    key,
    facts: () => sessionFacts(dir),
    fetch: fetcher,
    setTimer: () => () => {},
  });
  cleanups.push(() => sender.stop());

  await session.submit('Load the research skill. Research SQLite WAL internals', undefined, true);
  await sender.flush();

  const factsAfter = await sessionFacts(dir);
  assert.equal(factsAfter.title, 'Research SQLite WAL internals');
  assert.equal(factsAfter.titleSource, 'input');
  assert.equal((await catalog.getSession(key))?.title, 'SQLite WAL Internals');

  // Replay emits nothing new.
  const replayed = await readStream(session.harness, session.root, factsAfter, () => undefined, ctx);
  assert.deepEqual(replayed.fresh, []);

  // A person's manual rename is preserved even when a newer artifact version seals.
  await catalog.rename(key, 'My SQLite Notes');
  await session.submit('Revise the report', undefined, true);
  await sender.flush();
  assert.equal((await catalog.getSession(key))?.title, 'My SQLite Notes');

  // Clearing the manual rename reveals the newest artifact-derived default title.
  await catalog.rename(key, null);
  assert.equal((await catalog.getSession(key))?.title, 'SQLite WAL Internals (Revised)');
});
