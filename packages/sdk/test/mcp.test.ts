import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpClient, createMcpHandler, inProcessFetch, mcpExtension, type McpToolDef } from '../src/index.ts';
import { createJsonClient } from '../src/testing.ts';

const SAMPLE_TOOLS: McpToolDef[] = [
  {
    name: 'echo_text', description: 'Echo a message back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: true },
    annotations: { readOnlyHint: true },
    execute: async (args) => ({ text: `echo:${typeof args.text === 'string' ? args.text : ''}` }),
  },
  {
    name: 'boom_tool', description: 'Always throws.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    execute: async () => { throw new Error('kaboom'); },
  },
  {
    name: 'delete_item', description: 'Delete an item permanently.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: true },
    annotations: { destructiveHint: true },
    execute: async (args) => ({ text: `deleted:${typeof args.id === 'string' ? args.id : ''}` }),
  },
];

test('createMcpHandler serves stateless Streamable HTTP MCP (initialize, ping, notifications, tools/list, tools/call, errors)', async () => {
  const fakeFetch = inProcessFetch(createMcpHandler({ name: 'demo-mcp', version: '1.0.0', tools: SAMPLE_TOOLS }));
  const http = createJsonClient('http://mcp.test', { fetch: fakeFetch });

  assert.equal((await http.get('/mcp')).status, 405);
  assert.equal((await http.post<{ error?: { code: number } }>('/mcp', '{bad', { 'content-type': 'application/json' })).json.error?.code, -32700);
  assert.equal((await http.post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await http.post<{ error?: { code: number } }>('/mcp', { jsonrpc: '2.0', id: 9, method: 'nope/method' })).json.error?.code, -32601);

  const client = createMcpClient({ url: 'http://mcp.test/mcp', token: 'tok-1', fetch: fakeFetch });
  const init = await client.initialize();
  assert.deepEqual([init.serverInfo.name, init.protocolVersion], ['demo-mcp', '2025-03-26']);

  const listed = await client.listTools();
  assert.deepEqual(listed.map((t) => t.name), ['echo_text', 'boom_tool', 'delete_item']);
  assert.deepEqual([listed[0]!.annotations?.readOnlyHint, listed[2]!.annotations?.destructiveHint], [true, true]);

  assert.deepEqual(await client.callTool('echo_text', { text: 'hi' }), { text: 'echo:hi', isError: false });
  assert.deepEqual(await client.callTool('boom_tool', {}), { text: 'kaboom', isError: true });
  await assert.rejects(() => client.callTool('missing_tool', {}), /Unknown tool/);

  assert.equal((await http.post('/mcp', 'x'.repeat(1024 * 1024 + 16), { 'content-type': 'application/json' })).status, 413);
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
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const ext = await mcpExtension({ name: 'sse', url: 'http://sse.test/mcp', fetch: sseFetch });
  assert.deepEqual(seenMethods, ['initialize', 'tools/list']);
  assert.deepEqual((ext.tools ?? []).map((t) => t.name), ['sse_echo']);
});

test('mcpExtension registers discovered MCP tools as deferred and gates destructive tools', async () => {
  const ext = await mcpExtension({ name: 'demo', url: 'http://mcp.test/mcp', fetch: inProcessFetch(createMcpHandler({ name: 'demo-mcp', version: '1.0.0', tools: SAMPLE_TOOLS })) });
  const tools = ext.tools ?? [];
  assert.deepEqual(tools.map((t) => t.name), ['echo_text', 'boom_tool', 'delete_item']);
  assert.ok(tools.every((t) => t.deferred === true), 'MCP tools default to deferred: true');
  assert.match(tools.find((t) => t.name === 'delete_item')!.description, /Requires person approval/);
  assert.doesNotMatch(tools.find((t) => t.name === 'echo_text')!.description, /Requires person approval/);
});
