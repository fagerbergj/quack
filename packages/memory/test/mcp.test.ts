import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { createMcpClient, inProcessFetch } from '@quack/sdk';
import { makeAppContext, tempDirs } from '@quack/sdk/testing';
import { createMemoryApp, memorySessionExtensions, openMemoryDb } from '../src/index.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

test('memory app exposes /mcp and deferred memorySessionExtensions round-trips with per-turn search budget', async () => {
  const dbPath = join(dirs.make('quack-memory-mcp-'), 'memory.sqlite');
  const seed = openMemoryDb(dbPath);
  seed.replaceSessionChunks(
    { sessionKey: 'home:main', agent: 'quack', title: 'Coffee notes', updatedAt: 1_700_000_000_000, contentHash: 'h1', indexedAt: 1_700_000_000_000 },
    [{ id: 'home:main#0', sessionKey: 'home:main', chunkIdx: 0, sourceKind: 'session', artifactKind: null, title: 'Coffee notes', heading: 'Coffee', date: '2026-12-10', text: 'Favorite espresso roast is Ethiopian Guji.', context: 'Noted!', urls: [], embedding: new Uint8Array(new Float32Array([1, 0]).buffer) }],
  );
  seed.close();

  const app = createMemoryApp(
    makeAppContext({ dbPath, distributorUrl: 'http://dist.test', fetch: async () => new Response('not found', { status: 404 }) }),
    { embedder: async (texts) => texts.map(() => new Float32Array([1, 0])) },
  );
  try {
    const appFetch = inProcessFetch((req, res) => app.handle(req, res));
    const listed = await createMcpClient({ url: 'http://memory.test/mcp', fetch: appFetch }).listTools();
    assert.deepEqual(listed.map((t) => t.name), ['list_sessions', 'search_sessions', 'search_artifacts', 'search_tool_results', 'read_archive']);
    assert.ok(listed.every((t) => t.annotations?.readOnlyHint === true));

    const authHeaders: string[] = [];
    const authFetch: typeof fetch = async (input, init) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth) authHeaders.push(auth);
      return appFetch(input, init);
    };
    const [ext] = memorySessionExtensions({ deferred: true, endpoint: { url: 'http://memory.test', token: 'tok-mem' }, fetch: authFetch, maxSearchesPerTurn: 1 });
    const tools = ext!.tools ?? [];
    assert.ok(tools.every((t) => t.deferred === true));

    const fakeApi = { conversationId: ROOT_CONVERSATION_ID, snapshot: async () => ({ run: { inputs: ['r-1'] } }) };
    const exec = async (name: string, args: Record<string, unknown> = {}) => JSON.stringify((await tools.find((t) => t.name === name)!.execute(args as never, fakeApi as never, {} as never)).output);
    assert.match(await exec('list_sessions'), /home:main/);
    assert.match(await exec('search_sessions', { query: 'Ethiopian Guji' }), /Ethiopian Guji/);
    assert.match(await exec('search_sessions', { query: 'espresso' }), /Search limit reached/);
    assert.match(await exec('read_archive', { session_key: 'home:main', start_idx: 0 }), /Favorite espresso roast is Ethiopian Guji/);
    assert.ok(authHeaders.includes('Bearer tok-mem'));
  } finally {
    await app.stop();
  }
});
