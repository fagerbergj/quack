import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appMcpExtension, createMcpClient, createMcpHandler, inProcessFetch, mcpExtension, type McpToolDef } from '../src/index.ts';

const SAMPLE_TOOLS: McpToolDef[] = [
  {
    name: 'echo_text',
    description: 'Echo a message back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: true },
    annotations: { readOnlyHint: true },
    async execute(args) {
      return { text: `echo:${typeof args.text === 'string' ? args.text : ''}` };
    },
  },
  {
    name: 'boom_tool',
    description: 'Always throws.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    async execute() {
      throw new Error('kaboom');
    },
  },
  {
    name: 'delete_item',
    description: 'Delete an item permanently.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: true },
    annotations: { destructiveHint: true },
    async execute(args) {
      return { text: `deleted:${typeof args.id === 'string' ? args.id : ''}` };
    },
  },
];

test('createMcpHandler serves stateless Streamable HTTP MCP (initialize, ping, notifications, tools/list, tools/call, errors)', async () => {
  const handler = createMcpHandler({ name: 'demo-mcp', version: '1.0.0', tools: SAMPLE_TOOLS });
  const fakeFetch = inProcessFetch(handler);

  // Non-POST rejected with 405.
  const getRes = await fakeFetch('http://mcp.test/mcp', { method: 'GET' });
  assert.equal(getRes.status, 405);

  // Malformed JSON returns JSON-RPC -32700.
  const badJson = await fakeFetch('http://mcp.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
  const badBody = (await badJson.json()) as { error?: { code: number } };
  assert.equal(badBody.error?.code, -32700);

  // Notification without id returns 202 Accepted.
  const notif = await fakeFetch('http://mcp.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notif.status, 202);

  // Unknown method returns JSON-RPC -32601.
  const unknownMethod = await fakeFetch('http://mcp.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'nope/method' }),
  });
  assert.equal(((await unknownMethod.json()) as { error?: { code: number } }).error?.code, -32601);

  // Client round-trips initialize, ping, tools/list, and tools/call.
  const client = createMcpClient({ url: 'http://mcp.test/mcp', token: 'tok-1', fetch: fakeFetch });
  const init = await client.initialize();
  assert.equal(init.serverInfo.name, 'demo-mcp');
  assert.equal(init.protocolVersion, '2025-03-26');

  const listed = await client.listTools();
  assert.deepEqual(listed.map((t) => t.name), ['echo_text', 'boom_tool', 'delete_item']);
  assert.equal(listed[0]!.annotations?.readOnlyHint, true);
  assert.equal(listed[2]!.annotations?.destructiveHint, true);

  assert.deepEqual(await client.callTool('echo_text', { text: 'hi' }), { text: 'echo:hi', isError: false });
  assert.deepEqual(await client.callTool('boom_tool', {}), { text: 'kaboom', isError: true });
  await assert.rejects(() => client.callTool('missing_tool', {}), /Unknown tool/);

  // Oversize body rejected with HTTP 413.
  const huge = await fakeFetch('http://mcp.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'x'.repeat(1024 * 1024 + 16),
  });
  assert.equal(huge.status, 413);
});

test('createMcpClient sends MCP Accept header and parses text/event-stream SSE responses', async () => {
  const seenMethods: string[] = [];
  const sseFetch: typeof fetch = async (_input, init) => {
    const accept = new Headers(init?.headers).get('accept') ?? '';
    assert.match(accept, /application\/json/);
    assert.match(accept, /text\/event-stream/);
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { id: number; method: string };
    seenMethods.push(body.method);
    const result = body.method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sse', version: '1.0.0' } }
      : { tools: [{ name: 'sse_echo', description: 'Echo over SSE.', inputSchema: { type: 'object', properties: {} } }] };
    const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`;
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const ext = await mcpExtension({ name: 'sse', url: 'http://sse.test/mcp', fetch: sseFetch });
  assert.deepEqual(seenMethods, ['initialize', 'tools/list']);
  assert.deepEqual((ext.tools ?? []).map((t) => t.name), ['sse_echo']);
});

test('mcpExtension registers discovered MCP tools as deferred and gates destructive tools', async () => {
  const handler = createMcpHandler({ name: 'demo-mcp', version: '1.0.0', tools: SAMPLE_TOOLS });
  const ext = await mcpExtension({ name: 'demo', url: 'http://mcp.test/mcp', fetch: inProcessFetch(handler) });
  const tools = ext.tools ?? [];
  assert.deepEqual(tools.map((t) => t.name), ['echo_text', 'boom_tool', 'delete_item']);
  assert.ok(tools.every((t) => t.deferred === true), 'MCP tools default to deferred: true');
  assert.match(tools.find((t) => t.name === 'delete_item')!.description, /Requires person approval/);
  assert.doesNotMatch(tools.find((t) => t.name === 'echo_text')!.description, /Requires person approval/);
});

test('appMcpExtension forwards wrap hook to decorate registrations', async () => {
  const handler = createMcpHandler({ name: 'demo-mcp', version: '1.0.0', tools: SAMPLE_TOOLS });
  const wrapped: string[] = [];
  const [ext] = appMcpExtension('demo', SAMPLE_TOOLS, {
    endpoint: { url: 'http://mcp.test', token: 'tok' },
    fetch: inProcessFetch(handler),
    wrap: (reg, info) => {
      wrapped.push(info.name);
      return reg;
    },
  });
  assert.deepEqual(wrapped, ['echo_text', 'boom_tool', 'delete_item']);
  assert.equal((ext.tools ?? []).length, 3);
});
