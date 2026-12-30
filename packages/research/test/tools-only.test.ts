import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { Artifacts, artifactsExtension, latestSealed, type ArtifactKind } from '@quack/sdk';
import { jsonRes, listenServer, tempDirs } from '@quack/sdk/testing';
import { parseDeployment } from '@quack/session';
import { startSemanticSearchServer, startVcrServer } from '@quack/eval';
import { browserSessionExtensions } from '../../browser/src/index.ts';
import { manifest, researchSessionExtensions, SourcesDoc } from '../src/index.ts';
import { loopbackOk, openResearchSession, toolCall as call, withExaKey } from './helpers.ts';

const dirs = tempDirs();
const closers: Array<() => Promise<void>> = [];
after(async () => {
  await Promise.all(closers.map((c) => c()));
  dirs.cleanup();
});

test('research manifest validates config options while tolerating legacy judge keys', () => {
  const validate = manifest.validate!;
  assert.equal(typeof validate, 'function');
  const dep = parseDeployment({ providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192 } } } } });
  for (const ok of [undefined, {}, { report: false, exaUrl: 'https://exa.test', maxFetchBytes: 1024 }, { maxRevisions: 2 }]) {
    assert.deepEqual(validate(ok, dep), []);
  }
  for (const [bad, pat] of [
    ['bad', /must be an object/],
    [{ report: 'false' }, /report must be a boolean/],
    [{ exaUrl: 'ftp://exa.test' }, /exaUrl must be an http\(s\) URL/],
    [{ maxFetchBytes: 0 }, /maxFetchBytes must be a positive integer/],
  ] as const) {
    assert.match(validate(bad, dep).join('\n'), pat);
  }
});

test('report: false exposes web tools without submit_report and coexists with judge and another artifact extension', async () => {
  await withExaKey('test-key', async () => {
    const webSrv = await listenServer((req, res) => {
      if (req.url === '/doc') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('a'.repeat(35_000));
      res.writeHead(404).end('missing');
    });
    const exaSrv = await listenServer((_req, res) => {
      res.writeHead(200).end(JSON.stringify({ results: [{ title: 'API doc', url: `${webSrv.url}/doc`, text: 'Use PUT.' }] }));
    });
    closers.push(webSrv.close, exaSrv.close);

    assert.deepEqual(researchSessionExtensions({ exaUrl: exaSrv.url, report: false }, { isPublic: loopbackOk }).map((e) => e.name), ['research']);

    const noteKind: ArtifactKind = { kind: 'test.note', path: 'artifacts/note.md', tool: 'submit_note', validate: () => [] };
    const toolNames: string[][] = [];
    const descriptions = new Map<string, string>();
    const { session } = await openResearchSession({
      dir: dirs.make('quack-research-tools-only-'),
      config: { exaUrl: exaSrv.url, report: false },
      deps: { isPublic: loopbackOk },
      extra: [artifactsExtension([noteKind])],
      steps: [
        (ctx) => {
          const offered = ctx.messages.flatMap((msg) => (msg.role === 'system' ? msg.toolsAdded ?? [] : []));
          toolNames.push(offered.map((t) => t.name));
          for (const t of offered) descriptions.set(t.name, t.description);
          return call('web_search', { queries: ['api method'], count: 1 });
        },
        call('web_fetch', { urls: [`${webSrv.url}/doc`] }),
        call('read_source', { id: 's1', offset: 30_000 }),
        call('write', { path: 'artifacts/note.md', content: 'Checked API.\n' }),
        call('submit_note', {}),
        fauxAssistantMessage('Done.'),
      ],
    });
    try {
      const done = await session.submit('Check the API.', 'r-1', true);
      assert.equal(done.status === 'done' && done.answer, 'Done.');
      for (const n of ['web_search', 'web_fetch', 'read_source', 'submit_note']) assert.ok(toolNames[0].includes(n));
      assert.ok(!toolNames[0].includes('submit_report'), 'tools-only mode must not expose submit_report');
      assert.doesNotMatch(descriptions.get('web_fetch') ?? '', /in the report/i);
      assert.doesNotMatch(descriptions.get('web_search') ?? '', /cite it as a source/i);

      const sources = await session.harness.snapshot(SourcesDoc, session.root.id, BACKGROUND_CONTEXT);
      assert.deepEqual([sources?.sources.map((s) => s.id), sources?.found?.map((f) => f.url)], [['s1'], [`${webSrv.url}/doc`]]);
      const artifacts = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
      assert.deepEqual([artifacts?.kinds['test.note']?.versions.length, artifacts?.kinds['research.report']], [1, undefined]);
    } finally {
      await session.close();
    }
  });
});

test('default config still installs both research tools and the report artifact', () => {
  assert.deepEqual(researchSessionExtensions({}).map((e) => e.name), ['research', 'quack.artifacts:research.report']);
});

test('web_search and web_fetch work end-to-end offline against @quack/eval semantic search double', async () => {
  const docs = [
    { url: 'https://docs.sqlite.example/fts5', title: 'SQLite FTS5 Full-Text Search', publishedDate: '2026-04-20T00:00:00Z', text: 'FTS5 provides BM25 ranking and unicode61 tokenization for fast offline full-text indexing.' },
    { url: 'https://docs.cache.example/redis', title: 'Redis Eviction Policies', publishedDate: '2026-02-10T00:00:00Z', text: 'Configure maxmemory-policy allkeys-lru to evict cold keys under memory pressure.' },
  ];
  const exa = await startSemanticSearchServer({ docs });
  const vcr = await startVcrServer({
    mode: 'strict-offline',
    cassette: { version: 1, entries: docs.map((d) => ({ method: 'GET', url: d.url, status: 200, contentType: 'text/plain; charset=utf-8', body: d.text })) },
  });
  const prevProxy = process.env.QUACK_EVAL_FETCH_PROXY;
  process.env.QUACK_EVAL_FETCH_PROXY = vcr.fetchProxyUrl;
  try {
    await withExaKey('eval-vcr', async () => {
      const toolOutputs: string[] = [];
      const { session } = await openResearchSession({
        dir: dirs.make('quack-research-sem-'),
        config: { exaUrl: exa.url, report: false },
        withJudge: false,
        steps: [
          call('web_search', { queries: ['BM25 full-text tokenization'], count: 2 }),
          (ctx) => {
            const last = ctx.messages.at(-1);
            if (last && last.role === 'toolResult') toolOutputs.push(last.content.map((c) => ('text' in c ? c.text : '')).join('\n'));
            return call('web_fetch', { urls: ['https://docs.sqlite.example/fts5'] });
          },
          fauxAssistantMessage('Indexed with FTS5.'),
        ],
      });
      try {
        const done = await session.submit('How does FTS5 rank?', 'r-sem', true);
        assert.equal(done.status === 'done' && done.answer, 'Indexed with FTS5.');
        assert.match(toolOutputs[0] ?? '', /1\. SQLite FTS5 Full-Text Search \(2026-04-20\)/);
        assert.match(toolOutputs[0] ?? '', /https:\/\/docs\.sqlite\.example\/fts5/);
        const sources = await session.harness.snapshot(SourcesDoc, session.root.id, BACKGROUND_CONTEXT);
        assert.deepEqual([sources?.found?.[0]?.url, sources?.sources.map((s) => s.url)], ['https://docs.sqlite.example/fts5', ['https://docs.sqlite.example/fts5']]);
      } finally {
        await session.close();
      }
    });
  } finally {
    if (prevProxy === undefined) delete process.env.QUACK_EVAL_FETCH_PROXY;
    else process.env.QUACK_EVAL_FETCH_PROXY = prevProxy;
    await exa.close();
    await vcr.close();
  }
});

test('browser_fetch shares SourcesDoc with read_source and passes submit_report links_retrieved gate', async () => {
  const fullMarkdown = `${'Intro section. '.repeat(3)}TAIL_MARKER_FROM_READ_SOURCE`;
  const toolOutputs: string[] = [];
  const report = [
    '## Summary',
    'The rendered SPA documentation confirms TAIL_MARKER_FROM_READ_SOURCE [s1].',
    '',
    '## Assumptions',
    'The SPA requires headless browser rendering to populate its content.',
    '',
    '## Findings',
    '- The final page at https://spa.example/docs/v2 exposes the rendered guide [s1].',
    '- Redirecting from https://spa.example/docs reaches the same page [s1].',
    '',
  ].join('\n');

  const { session } = await openResearchSession({
    dir: dirs.make('quack-research-browser-'),
    extra: browserSessionExtensions({
      endpoint: { url: 'http://dist.local', token: 'tok' },
      fetch: async () => jsonRes({ url: 'https://spa.example/docs/v2', markdown: fullMarkdown, chars: fullMarkdown.length, truncated: false }),
    }),
    steps: [
      call('browser_fetch', { url: 'https://spa.example/docs', maxChars: 20 }),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === 'toolResult') toolOutputs.push(last.content.map((c) => ('text' in c ? c.text : '')).join('\n'));
        return call('read_source', { id: 's1', offset: 20 });
      },
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === 'toolResult') toolOutputs.push(last.content.map((c) => ('text' in c ? c.text : '')).join('\n'));
        return call('write', { path: 'artifacts/report.md', content: report });
      },
      call('submit_report', {}),
      fauxAssistantMessage('Delivered cited SPA report.'),
    ],
  });

  try {
    const done = await session.submit('Summarize the SPA docs.', 'r-browser', true);
    assert.equal(done.status === 'done' && done.answer, 'Delivered cited SPA report.');
    assert.match(toolOutputs[0] ?? '', /^\[s1\] https:\/\/spa\.example\/docs\/v2\n\n/);
    assert.match(toolOutputs[0] ?? '', /read_source id "s1" offset 20/);
    assert.match(toolOutputs[1] ?? '', /TAIL_MARKER_FROM_READ_SOURCE/);

    const sources = await session.harness.snapshot(SourcesDoc, session.root.id, BACKGROUND_CONTEXT);
    assert.equal(sources?.sources.length, 1);
    assert.deepEqual(
      { id: sources?.sources[0]?.id, url: sources?.sources[0]?.url, asked: sources?.sources[0]?.asked },
      { id: 's1', url: 'https://spa.example/docs/v2', asked: 'https://spa.example/docs' },
    );

    const artifacts = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
    const sealed = latestSealed(artifacts, 'research.report');
    assert.equal(sealed?.verdict?.passed, true);
  } finally {
    await session.close();
  }
});

test('browser_interact shares SourcesDoc with read_source and passes submit_report links_retrieved gate', async () => {
  const fullMarkdown = `${'Interactive tab content. '.repeat(3)}INTERACT_TAIL_MARKER`;
  const toolOutputs: string[] = [];
  const report = [
    '## Summary',
    'The interactive API tab confirms INTERACT_TAIL_MARKER [s1].',
    '',
    '## Assumptions',
    'The page requires clicking the API tab before its content renders.',
    '',
    '## Findings',
    '- The final page at https://spa.example/docs?tab=api exposes the tab content [s1].',
    '',
  ].join('\n');

  const { session } = await openResearchSession({
    dir: dirs.make('quack-research-interact-'),
    extra: browserSessionExtensions({
      endpoint: { url: 'http://dist.local', token: 'tok' },
      fetch: async () => jsonRes({
        url: 'https://spa.example/docs?tab=api',
        markdown: fullMarkdown,
        chars: fullMarkdown.length,
        truncated: false,
        stepsExecuted: 2,
        links: [{ href: 'https://spa.example/docs?tab=sdk', text: 'SDK' }],
      }),
    }),
    steps: [
      call('browser_interact', { url: 'https://spa.example/docs', steps: [{ type: 'click', selector: '#tab-api' }, { type: 'wait', ms: 200 }], maxChars: 24 }),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === 'toolResult') toolOutputs.push(last.content.map((c) => ('text' in c ? c.text : '')).join('\n'));
        return call('read_source', { id: 's1', offset: 24 });
      },
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === 'toolResult') toolOutputs.push(last.content.map((c) => ('text' in c ? c.text : '')).join('\n'));
        return call('write', { path: 'artifacts/report.md', content: report });
      },
      call('submit_report', {}),
      fauxAssistantMessage('Delivered cited interactive report.'),
    ],
  });

  try {
    const done = await session.submit('Inspect the API tab.', 'r-interact', true);
    assert.equal(done.status === 'done' && done.answer, 'Delivered cited interactive report.');
    assert.match(toolOutputs[0] ?? '', /^\[s1\] https:\/\/spa\.example\/docs\?tab=api\n\n/);
    assert.match(toolOutputs[0] ?? '', /Links:\n- SDK: https:\/\/spa\.example\/docs\?tab=sdk/);
    assert.match(toolOutputs[1] ?? '', /INTERACT_TAIL_MARKER/);

    const sources = await session.harness.snapshot(SourcesDoc, session.root.id, BACKGROUND_CONTEXT);
    assert.equal(sources?.sources.length, 1);
    assert.equal(sources?.sources[0]?.asked, 'https://spa.example/docs');

    const artifacts = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
    const sealed = latestSealed(artifacts, 'research.report');
    assert.equal(sealed?.verdict?.passed, true);
  } finally {
    await session.close();
  }
});
