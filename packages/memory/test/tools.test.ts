import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inProcessFetch } from '@quack/sdk';
import { jsonRes, makeAppContext } from '@quack/sdk/testing';
import { createMemoryApp } from '../src/app.ts';
import type { ExportedSession } from '../src/extract.ts';
import { manifest } from '../src/manifest.ts';
import { MAX_READ_CALLS_PER_TURN, MAX_SEARCH_CALLS_PER_TURN, memorySessionExtensions, memoryTools } from '../src/tools.ts';

const textOf = (res: { output?: Array<{ type: string; text?: string }> }) => res.output?.[0]?.text ?? '';
const fakeApi = (conversationId: string, runInput: () => string) =>
  ({ conversationId, snapshot: async () => ({ run: { inputs: [runInput()] } }) }) as unknown as Parameters<ReturnType<typeof memoryTools>[number]['execute']>[1];

describe('memory session tools & per-turn search budget', () => {
  test('list_sessions, search_sessions, search_artifacts, and read_archive work end-to-end and enforce the 5-search cap per turn', async () => {
    const exportsByKey: Record<string, ExportedSession> = {
      'research:mem': {
        session: { key: 'research:mem', agent: 'researcher', title: '2026 Agent Memory Report', lastActivity: '2026-11-28T00:00:00Z' },
        transcript: [{ kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'web_fetch', content: [{ type: 'text', text: '[s1] https://bench.example/memory-2026\n\nBenchmark' }] }] }],
        artifacts: [{ kind: 'research.report', version: 1, sealedAt: Date.parse('2026-11-28T00:00:00Z'), verdict: { passed: true }, content: '## Findings\nPlain hybrid RAG scored 96.8% at $1.70 compared to Hindsight [s1].' }],
      },
      'home:main': {
        session: { key: 'home:main', agent: 'quack', title: 'Home', lastActivity: '2026-11-29T00:00:00Z' },
        transcript: [
          { kind: 'pi.user', model: [{ role: 'user', content: 'For our doc feedback CLI, use Jev and Clef decision models with abstract and terminology sections.', timestamp: Date.parse('2026-10-15T12:00:00Z') }] },
          { kind: 'pi.assistant', model: [{ role: 'assistant', content: 'Saved: Jev/Clef decision pipeline with unsearchable-assistant-marker-77.' }] },
          { kind: 'pi.tool-result', ts: Date.parse('2026-10-15T12:01:00Z'), model: [{ role: 'toolResult', toolName: 'web_search', isError: true, content: 'Exa API returned 402 Payment Required: insufficient credits' }] },
        ],
      },
    };

    const reqUrl = (input: Parameters<typeof fetch>[0]) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const app = createMemoryApp(
      makeAppContext({
        distributorUrl: 'http://distributor.local',
        fetch: async (input) => {
          const m = /^\/sessions\/([^/]+)\/export$/.exec(new URL(reqUrl(input)).pathname);
          const found = m ? exportsByKey[decodeURIComponent(m[1]!)] : undefined;
          return found ? jsonRes(found) : jsonRes({}, 404);
        },
      }),
      { embedder: async (texts) => texts.map((t) => Float32Array.from([t.toLowerCase().includes('rag') ? 1 : 0, t.toLowerCase().includes('clef') ? 1 : 0])), now: () => 1_700_000_000_000 },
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

      const byName = Object.fromEntries(memoryTools({ endpoint: { url: 'http://memory.local', token: 'tok' }, fetch: countingFetch }).map((t) => [t.name, t]));
      assert.deepEqual(Object.keys(byName).sort(), ['list_sessions', 'read_archive', 'search_artifacts', 'search_sessions', 'search_tool_results']);

      let turn = 'turn-1';
      const api = fakeApi('conv-1', () => turn);
      const exec = async (name: string, args: Record<string, unknown> = {}) => textOf(await byName[name]!.execute(args as never, api, {} as never));

      const listText = await exec('list_sessions');
      assert.match(listText, /research:mem/);
      assert.match(listText, /home:main/);

      const artText = await exec('search_artifacts', { query: 'hybrid RAG 96.8', artifact_kind: 'research.report', after: '2026-11-01' });
      assert.match(artText, /session=research:mem/);
      assert.match(artText, /urls=1/);

      const sessText = await exec('search_sessions', { query: 'Clef terminology', after: '2026-10-01', before: '2026-10-31' });
      assert.match(sessText, /session=home:main/);
      assert.match(sessText, /date=2026-10-15/);

      const toolText = await exec('search_tool_results', { query: 'Exa 402 Payment Required', tool_name: 'web_search' });
      assert.match(toolText, /session=home:main/);
      assert.match(toolText, /tool=web_search/);

      for (let i = 0; i < MAX_SEARCH_CALLS_PER_TURN - 3; i++) await exec('search_sessions', { query: `extra query ${i}` });
      assert.equal(searchRequests, MAX_SEARCH_CALLS_PER_TURN);

      const capped = await exec('search_artifacts', { query: 'one too many' });
      assert.match(capped, /Search limit reached/);
      assert.match(capped, /Not on record/);
      assert.equal(searchRequests, MAX_SEARCH_CALLS_PER_TURN);

      const readText = await exec('read_archive', { session_key: 'research:mem', start_idx: 0 });
      assert.match(readText, /Plain hybrid RAG scored 96\.8%/);
      assert.match(readText, /Archive URLs: https:\/\/bench\.example\/memory-2026/);
      assert.doesNotMatch(readText, /Assistant reply:/);

      const chatReadText = await exec('read_archive', { session_key: 'home:main', start_idx: 0 });
      assert.match(chatReadText, /Jev and Clef decision models/);
      assert.match(chatReadText, /Assistant reply: Saved: Jev\/Clef decision pipeline with unsearchable-assistant-marker-77\./);

      for (let i = 0; i < MAX_READ_CALLS_PER_TURN - 2; i++) await exec('read_archive', { session_key: 'home:main', start_idx: 0 });
      assert.equal(readRequests, MAX_READ_CALLS_PER_TURN);

      const readCapped = await exec('read_archive', { session_key: 'home:main', start_idx: 0 });
      assert.match(readCapped, /Read limit reached/);
      assert.match(readCapped, /Synthesize your answer/);
      assert.equal(readRequests, MAX_READ_CALLS_PER_TURN);

      turn = 'turn-2';
      assert.match(await exec('search_sessions', { query: 'Clef', session_key: 'home:main' }), /session=home:main/);
      assert.equal(searchRequests, MAX_SEARCH_CALLS_PER_TURN + 1);
      assert.match(await exec('search_sessions', { query: 'Clef', session_key: 'sleeper:other' }), /No archive matches found/);
      assert.match(await exec('read_archive', { session_key: 'home:main', start_idx: 0 }), /Assistant reply:/);
      assert.equal(readRequests, MAX_READ_CALLS_PER_TURN + 1);
    } finally {
      await app.stop();
    }
  });

  test('loads cleanly without a primed appEndpoint and reports unavailable gracefully on invocation', async () => {
    assert.deepEqual([memorySessionExtensions().length, manifest.name, manifest.listen], [1, 'memory', ['run.ended']]);
    assert.ok((manifest.pages?.length ?? 0) >= 6);
    const listTool = memoryTools().find((t) => t.name === 'list_sessions')!;
    const res = await listTool.execute({} as never, fakeApi('c', () => 't'), {} as never);
    assert.equal(res.isError, true);
    assert.match(textOf(res), /Memory archive unavailable/);
  });
});
