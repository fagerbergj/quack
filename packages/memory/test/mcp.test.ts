import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { createMcpClient, inProcessFetch } from '@quack/sdk';
import { createMemoryApp, memorySessionExtensions, openMemoryDb } from '../src/index.ts';

test('memory app exposes /mcp and deferred memorySessionExtensions round-trips with per-turn search budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-memory-mcp-'));
  try {
    const dbPath = join(dir, 'memory.sqlite');
    const seed = openMemoryDb(dbPath);
    seed.replaceSessionChunks(
      {
        sessionKey: 'home:main',
        agent: 'quack',
        title: 'Coffee notes',
        updatedAt: 1_700_000_000_000,
        contentHash: 'h1',
        indexedAt: 1_700_000_000_000,
      },
      [{
        id: 'home:main#0',
        sessionKey: 'home:main',
        chunkIdx: 0,
        sourceKind: 'session',
        artifactKind: null,
        title: 'Coffee notes',
        heading: 'Coffee',
        date: '2026-12-10',
        text: 'Favorite espresso roast is Ethiopian Guji.',
        context: 'Noted!',
        urls: [],
        embedding: new Uint8Array(new Float32Array([1, 0]).buffer),
      }],
    );
    seed.close();

    const app = createMemoryApp(
      {
        settings: {},
        dbPath,
        distributorUrl: 'http://dist.test',
        fetch: (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch,
        deployment: {},
        env: {},
        subscribe: () => () => {},
      },
      { embedder: async (texts) => texts.map(() => new Float32Array([1, 0])) },
    );

    try {
      const appFetch = inProcessFetch((req, res) => app.handle(req, res));
      const client = createMcpClient({ url: 'http://memory.test/mcp', fetch: appFetch });
      const listed = await client.listTools();
      assert.deepEqual(listed.map((t) => t.name), ['list_sessions', 'search_sessions', 'search_artifacts', 'search_tool_results', 'read_archive']);
      assert.ok(listed.every((t) => t.annotations?.readOnlyHint === true));

      const authHeaders: string[] = [];
      const authFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (auth) authHeaders.push(auth);
        return appFetch(input, init);
      }) as typeof fetch;

      const [ext] = memorySessionExtensions({ deferred: true, endpoint: { url: 'http://memory.test', token: 'tok-mem' }, fetch: authFetch, maxSearchesPerTurn: 1 });
      const tools = ext!.tools ?? [];
      assert.ok(tools.every((t) => t.deferred === true));

      const fakeApi = { conversationId: ROOT_CONVERSATION_ID, snapshot: async () => ({ run: { inputs: ['r-1'] } }) };
      const listRes = await tools.find((t) => t.name === 'list_sessions')!.execute({} as never, fakeApi as never, {} as never);
      assert.match(JSON.stringify(listRes.output), /home:main/);

      const searchTool = tools.find((t) => t.name === 'search_sessions')!;
      const hit1 = await searchTool.execute({ query: 'Ethiopian Guji' } as never, fakeApi as never, {} as never);
      assert.match(JSON.stringify(hit1.output), /Ethiopian Guji/);

      const hit2 = await searchTool.execute({ query: 'espresso' } as never, fakeApi as never, {} as never);
      assert.match(JSON.stringify(hit2.output), /Search limit reached/);

      const readRes = await tools.find((t) => t.name === 'read_archive')!.execute({ session_key: 'home:main', start_idx: 0 } as never, fakeApi as never, {} as never);
      assert.match(JSON.stringify(readRes.output), /Favorite espresso roast is Ethiopian Guji/);
      assert.ok(authHeaders.includes('Bearer tok-mem'));
    } finally {
      await app.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
