import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inProcessFetch } from '@quack/sdk';
import { createMemoryApp } from '../src/app.ts';
import type { ExportedSession } from '../src/extract.ts';
import { manifest } from '../src/manifest.ts';
import { MAX_READ_CALLS_PER_TURN, MAX_SEARCH_CALLS_PER_TURN, memorySessionExtensions, memoryTools } from '../src/tools.ts';

const textOf = (res: { output?: Array<{ type: string; text?: string }> }) => res.output?.[0]?.text ?? '';

function fakeApi(conversationId: string, runInput: () => string) {
  return {
    conversationId,
    snapshot: async () => ({ run: { inputs: [runInput()] } }),
  } as unknown as Parameters<ReturnType<typeof memoryTools>[number]['execute']>[1];
}

describe('memory session tools & per-turn search budget', () => {
  test('list_sessions, search_sessions, search_artifacts, and read_archive work end-to-end and enforce the 5-search cap per turn', async () => {
    const exportsByKey: Record<string, ExportedSession> = {
      'research:mem': {
        session: { key: 'research:mem', agent: 'researcher', title: '2026 Agent Memory Report', lastActivity: '2026-11-28T00:00:00Z' },
        transcript: [
          { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'web_fetch', content: [{ type: 'text', text: '[s1] https://bench.example/memory-2026\n\nBenchmark' }] }] },
        ],
        artifacts: [
          { kind: 'research.report', version: 1, sealedAt: Date.parse('2026-11-28T00:00:00Z'), verdict: { passed: true }, content: '## Findings\nPlain hybrid RAG scored 96.8% at $1.70 compared to Hindsight [s1].' },
        ],
      },
      'home:main': {
        session: { key: 'home:main', agent: 'quack', title: 'Home', lastActivity: '2026-11-29T00:00:00Z' },
        transcript: [
          {
            kind: 'pi.user',
            model: [{ role: 'user', content: 'For our doc feedback CLI, use Jev and Clef decision models with abstract and terminology sections.', timestamp: Date.parse('2026-10-15T12:00:00Z') }],
          },
          {
            kind: 'pi.assistant',
            model: [{ role: 'assistant', content: 'Saved: Jev/Clef decision pipeline with unsearchable-assistant-marker-77.' }],
          },
          {
            kind: 'pi.tool-result',
            ts: Date.parse('2026-10-15T12:01:00Z'),
            model: [{ role: 'toolResult', toolName: 'web_search', isError: true, content: 'Exa API returned 402 Payment Required: insufficient credits' }],
          },
        ],
      },
    };

    const reqUrl = (input: Parameters<typeof fetch>[0]) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const app = createMemoryApp(
      {
        settings: {},
        dbPath: ':memory:',
        distributorUrl: 'http://distributor.local',
        fetch: async (input) => {
          const m = /^\/sessions\/([^/]+)\/export$/.exec(new URL(reqUrl(input)).pathname);
          const found = m ? exportsByKey[decodeURIComponent(m[1]!)] : undefined;
          return found ? new Response(JSON.stringify(found), { status: 200 }) : new Response('{}', { status: 404 });
        },
        deployment: {},
        env: {},
        subscribe: () => () => {},
      },
      {
        embedder: async (texts) => texts.map((t) => Float32Array.from([t.toLowerCase().includes('rag') ? 1 : 0, t.toLowerCase().includes('clef') ? 1 : 0])),
        now: () => 1_700_000_000_000,
      },
    );

    let searchRequests = 0;
    let readRequests = 0;
    const rawFetch = inProcessFetch((req, res) => app.handle(req, res));
    const countingFetch: typeof fetch = async (input, init) => {
      const path = new URL(reqUrl(input)).pathname;
      if (path === '/search') searchRequests++;
      if (path.endsWith('/chunks')) readRequests++;
      return rawFetch(input, init);
    };

    try {
      await app.indexer.indexSession('research:mem');
      await app.indexer.indexSession('home:main');

      const tools = memoryTools({ endpoint: { url: 'http://memory.local', token: 'tok' }, fetch: countingFetch });
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      assert.deepEqual(Object.keys(byName).sort(), ['list_sessions', 'read_archive', 'search_artifacts', 'search_sessions', 'search_tool_results']);

      let turn = 'turn-1';
      const api = fakeApi('conv-1', () => turn);

      const listRes = await byName.list_sessions!.execute({} as never, api, {} as never);
      const listText = textOf(listRes);
      assert.match(listText, /research:mem/);
      assert.match(listText, /home:main/);

      // 5 combined searches across search_artifacts + search_sessions succeed, including after/before bounds.
      const artRes = await byName.search_artifacts!.execute({ query: 'hybrid RAG 96.8', artifact_kind: 'research.report', after: '2026-11-01' } as never, api, {} as never);
      const artText = textOf(artRes);
      assert.match(artText, /session=research:mem/);
      assert.match(artText, /urls=1/);

      const sessRes = await byName.search_sessions!.execute({ query: 'Clef terminology', after: '2026-10-01', before: '2026-10-31' } as never, api, {} as never);
      assert.match(textOf(sessRes), /session=home:main/);
      assert.match(textOf(sessRes), /date=2026-10-15/);

      const toolRes = await byName.search_tool_results!.execute({ query: 'Exa 402 Payment Required', tool_name: 'web_search' } as never, api, {} as never);
      assert.match(textOf(toolRes), /session=home:main/);
      assert.match(textOf(toolRes), /tool=web_search/);

      for (let i = 0; i < MAX_SEARCH_CALLS_PER_TURN - 3; i++) {
        await byName.search_sessions!.execute({ query: `extra query ${i}` } as never, api, {} as never);
      }
      assert.equal(searchRequests, MAX_SEARCH_CALLS_PER_TURN);

      // 6th search call in the same turn is blocked locally without hitting HTTP.
      const capped = await byName.search_artifacts!.execute({ query: 'one too many' } as never, api, {} as never);
      assert.match(textOf(capped), /Search limit reached/);
      assert.match(textOf(capped), /Not on record/);
      assert.equal(searchRequests, MAX_SEARCH_CALLS_PER_TURN);

      // read_archive still works after search cap is reached, returning URLs and paired assistant replies.
      const readRes = await byName.read_archive!.execute({ session_key: 'research:mem', start_idx: 0 } as never, api, {} as never);
      const readText = textOf(readRes);
      assert.match(readText, /Plain hybrid RAG scored 96\.8%/);
      assert.match(readText, /Archive URLs: https:\/\/bench\.example\/memory-2026/);
      assert.doesNotMatch(readText, /Assistant reply:/);

      const chatRead = await byName.read_archive!.execute({ session_key: 'home:main', start_idx: 0 } as never, api, {} as never);
      const chatReadText = textOf(chatRead);
      assert.match(chatReadText, /Jev and Clef decision models/);
      assert.match(chatReadText, /Assistant reply: Saved: Jev\/Clef decision pipeline with unsearchable-assistant-marker-77\./);

      // Remaining read_archive calls up to MAX_READ_CALLS_PER_TURN succeed; the next is capped locally.
      for (let i = 0; i < MAX_READ_CALLS_PER_TURN - 2; i++) {
        await byName.read_archive!.execute({ session_key: 'home:main', start_idx: 0 } as never, api, {} as never);
      }
      assert.equal(readRequests, MAX_READ_CALLS_PER_TURN);

      const readCapped = await byName.read_archive!.execute({ session_key: 'home:main', start_idx: 0 } as never, api, {} as never);
      assert.match(textOf(readCapped), /Read limit reached/);
      assert.match(textOf(readCapped), /Synthesize your answer/);
      assert.equal(readRequests, MAX_READ_CALLS_PER_TURN);

      // Advancing to a new turn resets both per-turn search and read budgets.
      turn = 'turn-2';
      const nextTurn = await byName.search_sessions!.execute({ query: 'Clef', session_key: 'home:main' } as never, api, {} as never);
      assert.match(textOf(nextTurn), /session=home:main/);
      assert.equal(searchRequests, MAX_SEARCH_CALLS_PER_TURN + 1);

      const otherSession = await byName.search_sessions!.execute({ query: 'Clef', session_key: 'sleeper:other' } as never, api, {} as never);
      assert.match(textOf(otherSession), /No archive matches found/);

      const nextRead = await byName.read_archive!.execute({ session_key: 'home:main', start_idx: 0 } as never, api, {} as never);
      assert.match(textOf(nextRead), /Assistant reply:/);
      assert.equal(readRequests, MAX_READ_CALLS_PER_TURN + 1);
    } finally {
      await app.stop();
    }
  });

  test('loads cleanly without a primed appEndpoint and reports unavailable gracefully on invocation', async () => {
    const exts = memorySessionExtensions();
    assert.equal(exts.length, 1);
    assert.equal(manifest.name, 'memory');
    assert.deepEqual(manifest.listen, ['run.ended']);
    assert.ok((manifest.pages?.length ?? 0) >= 6);

    const tools = memoryTools();
    const listTool = tools.find((t) => t.name === 'list_sessions')!;
    const res = await listTool.execute({} as never, fakeApi('c', () => 't'), {} as never);
    assert.equal(res.isError, true);
    assert.match(textOf(res), /Memory archive unavailable/);
  });
});
