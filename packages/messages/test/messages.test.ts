import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test from 'node:test';
import type { App, AppContext } from '@quack/sdk';
import { createMessagesApp, createMessagesClient, messagesTools, settingsProblems } from '../src/index.ts';

function makeCtx(overrides: Partial<AppContext> = {}): AppContext {
  return {
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    deployment: { providers: {}, defaultModel: '' } as unknown as AppContext['deployment'],
    env: {},
    fetch,
    peerFetch: () => fetch,
    subscribe: () => () => {},
    manifests: [],
    settings: undefined,
    ...overrides,
  };
}

async function req(app: App, method: string, path: string, body?: string): Promise<{ status: number; data: Record<string, unknown> }> {
  const srv = createServer((r: IncomingMessage, s: ServerResponse) => void app.handle(r, s));
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = srv.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body }),
    });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

test('settingsProblems validates messages settings cleanly', () => {
  assert.deepEqual(settingsProblems(undefined), []);
  assert.deepEqual(settingsProblems({ baseUrl: 'http://quack-gmessages:8090', urlEnv: 'GMESSAGES_URL', tokenEnv: 'GMESSAGES_TOKEN' }), []);
  assert.ok(settingsProblems({ nope: 1 }).some((p) => p.includes('unknown')));
  assert.ok(settingsProblems({ baseUrl: 'ftp://bad' }).some((p) => p.includes('http(s)')));
  assert.ok(settingsProblems({ urlEnv: '' }).some((p) => p.includes('urlEnv')));
});

test('messages app handles unconfigured state gracefully and proxies pairing + read-only routes', async () => {
  const unconfigured = createMessagesApp(makeCtx());
  const st0 = await req(unconfigured, 'GET', '/status');
  assert.equal(st0.status, 200);
  assert.equal(st0.data.configured, false);
  assert.deepEqual(st0.data.missingEnv, ['GMESSAGES_URL']);
  assert.equal((await req(unconfigured, 'GET', '/conversations')).status, 503);

  const seen: Array<{ method: string; path: string; auth: string | null; body?: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const hdrs = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    seen.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, auth: hdrs.get('authorization'), body: bodyText });
    if (u.pathname === '/status') return Response.json({ state: 'connected', phoneResponding: true, conversationCount: 2, messageCount: 15, lastSyncAt: '2026-12-08T17:00:00Z' });
    if (u.pathname === '/pair/start') {
      return Response.json(bodyText
        ? { state: 'pairing', pairingMode: 'google', pairingEmoji: '🦊', phoneResponding: true, conversationCount: 0, messageCount: 0 }
        : { state: 'pairing', pairingMode: 'qr', qrPngDataUrl: 'data:image/png;base64,abc', phoneResponding: true, conversationCount: 0, messageCount: 0 });
    }
    if (u.pathname === '/conversations') return Response.json({ conversations: [{ id: 'c1', name: 'Mom', isGroup: false, unread: true, lastMessageMs: 1, lastMessageAt: '2026-12-08T16:50:00Z', latestPreview: 'Bring pie?', latestFromMe: false }] });
    if (u.pathname === '/conversations/c1/messages') return Response.json({ conversation: { id: 'c1', name: 'Mom', isGroup: false, unread: true, lastMessageMs: 1, latestFromMe: false }, messages: [{ id: 'm1', conversationId: 'c1', senderName: 'Mom', fromMe: false, body: 'Bring pie?', timestampMs: 1, timestamp: '2026-12-08T16:50:00Z' }] });
    if (u.pathname === '/search') return Response.json({ query: 'pie', results: [{ id: 'm1', conversationId: 'c1', conversationName: 'Mom', isGroup: false, senderName: 'Mom', fromMe: false, body: 'Bring pie?', timestampMs: 1, timestamp: '2026-12-08T16:50:00Z' }] });
    if (u.pathname === '/unanswered') return Response.json({ days: 7, threads: [{ id: 'c1', name: 'Mom', isGroup: false, unread: true, lastMessageMs: 1, lastMessageAt: '2026-12-08T16:50:00Z', latestFromMe: false, lastMessageBody: 'Bring pie?', pendingReplyCount: 1 }] });
    return Response.json({ error: 'not found' }, { status: 404 });
  }) as typeof fetch;

  const distFetch = (() => { throw new Error('sidecar must not use distributor ctx.fetch'); }) as unknown as typeof fetch;
  const app = createMessagesApp(makeCtx({ env: { GMESSAGES_URL: 'http://gm.internal:8090', GMESSAGES_TOKEN: 'tok-123' }, fetch: distFetch }), { fetch: fakeFetch });
  const st = await req(app, 'GET', '/status');
  assert.equal(st.status, 200);
  assert.equal(st.data.configured, true);
  assert.equal(st.data.state, 'connected');
  assert.equal(seen[0]?.auth, 'Bearer tok-123');

  const pair = await req(app, 'POST', '/pair/start', JSON.stringify({ cookies: 'Cookie: SID=s1' }));
  assert.equal(pair.status, 200);
  assert.equal(pair.data.pairingEmoji, '🦊');
  assert.equal(seen.at(-1)?.body, JSON.stringify({ cookies: 'Cookie: SID=s1' }));

  const pairObj = await req(app, 'POST', '/pair/start', JSON.stringify({ cookies: { SID: 's1', OSID: 'o1' } }));
  assert.equal(pairObj.status, 200);
  assert.equal(seen.at(-1)?.body, JSON.stringify({ cookies: { SID: 's1', OSID: 'o1' } }));

  assert.equal((await req(app, 'POST', '/pair/start', JSON.stringify({ cookies: 42 }))).status, 400);
  assert.equal((await req(app, 'POST', '/pair/start', JSON.stringify({ cookie: 'typo' }))).status, 400);
  assert.equal((await req(app, 'POST', '/pair/start', '{bad-json')).status, 400);
  assert.equal((await req(app, 'POST', '/pair/start', JSON.stringify({ cookies: 'x'.repeat(70_000) }))).status, 413);
  assert.equal((await req(app, 'GET', '/search')).status, 400);

  // Exercise all 4 read-only session tools against the mounted app.
  const srv = createServer((r, s) => void app.handle(r, s));
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = srv.address() as { port: number };
    const directTools = messagesTools({
      endpoint: { url: `http://127.0.0.1:${port}`, token: 'tok' },
    });
    assert.deepEqual(directTools.map((t) => t.name), ['messages_list', 'messages_read', 'messages_search', 'messages_unanswered']);

    const byName = new Map(directTools.map((t) => [t.name, t]));
    const textOf = (out: { output?: ReadonlyArray<{ type: string; text?: string }> }) => out.output?.[0]?.text ?? '';

    const listOut = await byName.get('messages_list')!.execute({ unreadOnly: true } as never, {} as never, {} as never);
    assert.match(textOf(listOut), /BEGIN EXTERNAL TEXT MESSAGES/);
    assert.match(textOf(listOut), /Mom.*Bring pie\?/);

    const readOut = await byName.get('messages_read')!.execute({ conversationId: 'c1' } as never, {} as never, {} as never);
    assert.match(textOf(readOut), /^--- BEGIN EXTERNAL TEXT MESSAGES.*\nConversation: Mom \(id=c1\)\n.*Mom: Bring pie\?/s);

    const searchOut = await byName.get('messages_search')!.execute({ query: 'pie' } as never, {} as never, {} as never);
    assert.match(textOf(searchOut), /Bring pie\?/);

    const unansOut = await byName.get('messages_unanswered')!.execute({ days: 7 } as never, {} as never, {} as never);
    assert.match(textOf(unansOut), /1 awaiting reply/);

    // Verify sidecar client propagates HTTP error status and maps timeouts cleanly.
    const client = createMessagesClient({ baseUrl: 'http://gm.internal:8090', fetch: fakeFetch });
    await assert.rejects(() => client.sync(), /not found/);
    const slowClient = createMessagesClient({
      baseUrl: 'http://gm.internal:8090',
      fetch: (async () => {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }) as typeof fetch,
    });
    await assert.rejects(() => slowClient.startPairing({ cookies: 'SID=1' }), /waiting for an emoji/i);
    await assert.rejects(() => slowClient.status(), { message: 'The Google Messages sidecar timed out.' });
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
