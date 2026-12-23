import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { Artifacts, artifactsExtension, type ArtifactKind } from '@quack/sdk';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import { manifest as judgeManifest } from '@quack/judge';
import { startSemanticSearchServer, startVcrServer } from '@quack/eval';
import { isPublicAddress, manifest, researchSessionExtensions, SourcesDoc } from '../src/index.ts';

const servers: Server[] = [];
const dirs: string[] = [];
after(async () => {
  servers.forEach((s) => s.close());
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler).listen(0);
  servers.push(server);
  await new Promise((r) => server.once('listening', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const loopbackOk = (ip: string) => ip === '127.0.0.1' || isPublicAddress(ip);
const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' });

async function withExaKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.QUACK_EXA_API_KEY;
  process.env.QUACK_EXA_API_KEY = key;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.QUACK_EXA_API_KEY;
    else process.env.QUACK_EXA_API_KEY = prev;
  }
}

test('research manifest validates config options while tolerating legacy judge keys', () => {
  const validate = manifest.validate!;
  assert.equal(typeof validate, 'function');
  const dep = parseDeployment({ providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192 } } } } });
  assert.deepEqual(validate(undefined, dep), []);
  assert.deepEqual(validate({}, dep), []);
  assert.deepEqual(validate({ report: false, exaUrl: 'https://exa.test', maxFetchBytes: 1024 }, dep), []);
  // Pinned snapshots from before #2060 may still carry judge keys inside research config.
  assert.deepEqual(validate({ maxRevisions: 2 }, dep), []);
  assert.match(validate('bad', dep).join('\n'), /must be an object/);
  assert.match(validate({ report: 'false' }, dep).join('\n'), /report must be a boolean/);
  assert.match(validate({ exaUrl: 'ftp://exa.test' }, dep).join('\n'), /exaUrl must be an http\(s\) URL/);
  assert.match(validate({ maxFetchBytes: 0 }, dep).join('\n'), /maxFetchBytes must be a positive integer/);
});

test('report: false exposes web tools without submit_report and coexists with judge and another artifact extension', async () => {
  await withExaKey('test-key', async () => {
    const webUrl = await listen((req, res) => {
      if (req.url === '/doc') return res.writeHead(200, { 'content-type': 'text/plain' }).end('a'.repeat(35_000));
      res.writeHead(404).end('missing');
    });
    const exaUrl = await listen((_req, res) => {
      res.writeHead(200).end(JSON.stringify({ results: [{ title: 'API doc', url: `${webUrl}/doc`, text: 'Use PUT.' }] }));
    });

    const exts = researchSessionExtensions({ exaUrl, report: false }, { isPublic: loopbackOk });
    assert.deepEqual(exts.map((e) => e.name), ['research']);

    const noteKind: ArtifactKind = { kind: 'test.note', path: 'artifacts/note.md', tool: 'submit_note', validate: () => [] };
    const toolNames: string[][] = [];
    const descriptions = new Map<string, string>();
    const faux = fauxProvider({ models: [{ id: 'worker' }] });
    faux.setResponses([
      (ctx) => {
        const offered = ctx.messages.flatMap((msg) => (msg.role === 'system' ? msg.toolsAdded ?? [] : []));
        toolNames.push(offered.map((t) => t.name));
        for (const t of offered) descriptions.set(t.name, t.description);
        return call('web_search', { queries: ['api method'], count: 1 });
      },
      call('web_fetch', { urls: [`${webUrl}/doc`] }),
      call('read_source', { id: 's1', offset: 30_000 }),
      call('write', { path: 'artifacts/note.md', content: 'Checked API.\n' }),
      call('submit_note', {}),
      fauxAssistantMessage('Done.'),
    ]);
    const judgeFaux = fauxProvider({ provider: 'judge', models: [{ id: 'j' }] });
    const models = buildModels(parseDeployment({ defaultModel: 'unused/m', providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } } } }));
    models.setProvider(faux.provider);
    models.setProvider(judgeFaux.provider);
    const m = faux.getModel();
    const dir = await mkdtemp(join(tmpdir(), 'quack-research-tools-only-'));
    dirs.push(dir);
    const judge = await judgeManifest.session!({ judgeModel: { provider: 'judge', modelId: 'j' } }, {}, []);
    const session = await openSession({
      dir,
      models,
      agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...judge, ...exts, artifactsExtension([noteKind])] },
    });
    const done = await session.submit('Check the API.', 'r-1', true);
    assert.equal(done.status === 'done' && done.answer, 'Done.');
    assert.ok(toolNames[0].includes('web_search'));
    assert.ok(toolNames[0].includes('web_fetch'));
    assert.ok(toolNames[0].includes('read_source'));
    assert.ok(toolNames[0].includes('submit_note'));
    assert.ok(!toolNames[0].includes('submit_report'), 'tools-only mode must not expose submit_report');
    assert.doesNotMatch(descriptions.get('web_fetch') ?? '', /in the report/i);
    assert.doesNotMatch(descriptions.get('web_search') ?? '', /cite it as a source/i);

    const sources = await session.harness.snapshot(SourcesDoc, session.root.id, BACKGROUND_CONTEXT);
    assert.deepEqual(sources?.sources.map((s) => s.id), ['s1']);
    assert.deepEqual(sources?.found?.map((f) => f.url), [`${webUrl}/doc`]);
    const artifacts = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
    assert.equal(artifacts?.kinds['test.note']?.versions.length, 1);
    assert.equal(artifacts?.kinds['research.report'], undefined);
    await session.close();
  });
});

test('default config still installs both research tools and the report artifact', () => {
  const exts = researchSessionExtensions({});
  assert.deepEqual(exts.map((e) => e.name), ['research', 'quack.artifacts:research.report']);
});

test('web_search and web_fetch work end-to-end offline against @quack/eval semantic search double', async () => {
  const docs = [
    {
      url: 'https://docs.sqlite.example/fts5',
      title: 'SQLite FTS5 Full-Text Search',
      publishedDate: '2026-04-20T00:00:00Z',
      text: 'FTS5 provides BM25 ranking and unicode61 tokenization for fast offline full-text indexing.',
    },
    {
      url: 'https://docs.cache.example/redis',
      title: 'Redis Eviction Policies',
      publishedDate: '2026-02-10T00:00:00Z',
      text: 'Configure maxmemory-policy allkeys-lru to evict cold keys under memory pressure.',
    },
  ];
  const exa = await startSemanticSearchServer({ docs });
  const vcr = await startVcrServer({
    mode: 'strict-offline',
    cassette: {
      version: 1,
      entries: docs.map((d) => ({ method: 'GET', url: d.url, status: 200, contentType: 'text/plain; charset=utf-8', body: d.text })),
    },
  });
  const prevProxy = process.env.QUACK_EVAL_FETCH_PROXY;
  process.env.QUACK_EVAL_FETCH_PROXY = vcr.fetchProxyUrl;
  try {
    await withExaKey('eval-vcr', async () => {
      const exts = researchSessionExtensions({ exaUrl: exa.url, report: false });
      const faux = fauxProvider({ models: [{ id: 'worker' }] });
      const toolOutputs: string[] = [];
      faux.setResponses([
        call('web_search', { queries: ['BM25 full-text tokenization'], count: 2 }),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last && last.role === 'toolResult') {
            toolOutputs.push(last.content.map((c) => ('text' in c ? c.text : '')).join('\n'));
          }
          return call('web_fetch', { urls: ['https://docs.sqlite.example/fts5'] });
        },
        fauxAssistantMessage('Indexed with FTS5.'),
      ]);
      const models = buildModels(parseDeployment({ defaultModel: 'unused/m', providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } } } }));
      models.setProvider(faux.provider);
      const m = faux.getModel();
      const dir = await mkdtemp(join(tmpdir(), 'quack-research-sem-'));
      dirs.push(dir);
      const session = await openSession({
        dir,
        models,
        agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...exts] },
      });
      try {
        const done = await session.submit('How does FTS5 rank?', 'r-sem', true);
        assert.equal(done.status === 'done' && done.answer, 'Indexed with FTS5.');
        assert.match(toolOutputs[0] ?? '', /1\. SQLite FTS5 Full-Text Search \(2026-04-20\)/);
        assert.match(toolOutputs[0] ?? '', /https:\/\/docs\.sqlite\.example\/fts5/);
        const sources = await session.harness.snapshot(SourcesDoc, session.root.id, BACKGROUND_CONTEXT);
        assert.equal(sources?.found?.[0]?.url, 'https://docs.sqlite.example/fts5');
        assert.deepEqual(sources?.sources.map((s) => s.url), ['https://docs.sqlite.example/fts5']);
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
