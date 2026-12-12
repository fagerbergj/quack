import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineExtension, defineTool, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { gated } from './gate.ts';
import { appEndpoint, methodNotAllowed } from './http.ts';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
const MAX_MCP_BODY_BYTES = 1024 * 1024;

export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpToolInfo = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
};

export type McpToolDef = McpToolInfo & {
  execute: (args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>;
};

export type McpServerOptions = {
  name: string;
  version: string;
  tools: readonly McpToolDef[];
};

export type McpClientOptions = {
  url: string;
  token?: string;
  fetch?: typeof fetch;
};

export type McpExtensionOptions = McpClientOptions & {
  name: string;
  /** Hide discovered tools from the initial prompt so `tool_search` / `load_skill` load them on demand (default: true). */
  deferred?: boolean;
  /** Override which MCP tools are wrapped in Quack's durable `gated()` approval (default: tools with `destructiveHint: true`). */
  gate?: (tool: McpToolInfo) => boolean;
  /** Pre-discovered tool list; when omitted, `mcpExtension` calls `tools/list` once on load. */
  tools?: readonly McpToolInfo[];
};

type JsonRpcId = string | number | null;
type JsonRpcRequest = { jsonrpc?: unknown; id?: JsonRpcId; method?: unknown; params?: unknown };

const writeJsonRpc = (res: ServerResponse, status: number, payload: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(payload));
};

const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function readRpcBody(req: IncomingMessage): Promise<{ ok: true; body: JsonRpcRequest } | { ok: false; status: number; code: number; message: string }> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_MCP_BODY_BYTES) {
      // Drain the rest of the request so keep-alive sockets are not stranded.
      req.resume();
      return { ok: false, status: 413, code: -32600, message: 'request body too large' };
    }
    chunks.push(chunk);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, status: 200, code: -32600, message: 'invalid JSON-RPC request' };
    return { ok: true, body: parsed as JsonRpcRequest };
  } catch {
    return { ok: false, status: 200, code: -32700, message: 'parse error' };
  }
}

async function handleToolCall(byName: ReadonlyMap<string, McpToolDef>, params: unknown, id: JsonRpcId) {
  const rec = (params && typeof params === 'object' && !Array.isArray(params) ? params : {}) as { name?: unknown; arguments?: unknown };
  const name = typeof rec.name === 'string' ? rec.name : '';
  const tool = byName.get(name);
  if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}`);
  const args = (rec.arguments && typeof rec.arguments === 'object' && !Array.isArray(rec.arguments) ? rec.arguments : {}) as Record<string, unknown>;
  try {
    const result = await tool.execute(args);
    return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: result.text }], ...(result.isError && { isError: true }) } };
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } };
  }
}

/** Stateless Streamable HTTP MCP server handler (protocol 2025-03-26) for mounting on an extension's `/mcp` route. */
export function createMcpHandler(opts: McpServerOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const byName = new Map(opts.tools.map((t) => [t.name, t]));
  const listed: McpToolInfo[] = opts.tools.map(({ name, description, inputSchema, annotations }) => ({
    name,
    description,
    inputSchema,
    ...(annotations && { annotations }),
  }));

  return async (req, res) => {
    if (req.method !== 'POST') { methodNotAllowed(res, 'POST'); return; }
    const read = await readRpcBody(req);
    if (!read.ok) { writeJsonRpc(res, read.status, rpcError(null, read.code, read.message)); return; }
    const { id, method, params } = read.body;
    if (typeof method !== 'string') { writeJsonRpc(res, 200, rpcError(id ?? null, -32600, 'method must be a string')); return; }
    // JSON-RPC notifications omit `id` and answer 202 Accepted per MCP Streamable HTTP.
    if (id === undefined) { res.writeHead(202).end(); return; }
    if (method === 'initialize') {
      writeJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: opts.name, version: opts.version } },
      });
      return;
    }
    if (method === 'ping') { writeJsonRpc(res, 200, { jsonrpc: '2.0', id, result: {} }); return; }
    if (method === 'tools/list') { writeJsonRpc(res, 200, { jsonrpc: '2.0', id, result: { tools: listed } }); return; }
    if (method === 'tools/call') { writeJsonRpc(res, 200, await handleToolCall(byName, params, id)); return; }
    writeJsonRpc(res, 200, rpcError(id, -32601, `Method not found: ${method}`));
  };
}

function extractText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((p): p is { type?: string; text?: string } => Boolean(p && typeof p === 'object'))
    .map((p) => (typeof p.text === 'string' ? p.text : JSON.stringify(p)))
    .join('\n');
}

async function parseMcpResponse<T>(res: Response): Promise<{ result?: T; error?: { code: number; message: string } }> {
  const ct = res.headers.get('content-type') ?? '';
  if (!ct.includes('text/event-stream')) {
    return (await res.json()) as { result?: T; error?: { code: number; message: string } };
  }
  const raw = await res.text();
  const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  const last = dataLines.at(-1);
  if (!last) throw new Error('MCP SSE response contained no JSON-RPC payload');
  return JSON.parse(last) as { result?: T; error?: { code: number; message: string } };
}

/** Stateless Streamable HTTP MCP client supporting `initialize`, `listTools`, and `callTool`. */
export function createMcpClient(opts: McpClientOptions) {
  const doFetch = opts.fetch ?? fetch;
  let seq = 0;

  async function rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const res = await doFetch(opts.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, ...(params && { params }) }),
    });
    if (!res.ok) throw new Error(`MCP ${method} failed: HTTP ${res.status}`);
    const payload = await parseMcpResponse<T>(res);
    if (payload.error) throw new Error(payload.error.message);
    return payload.result as T;
  }

  return {
    initialize: () =>
      rpc<{ protocolVersion: string; capabilities: Record<string, unknown>; serverInfo: { name: string; version: string } }>('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'quack', version: '1.0.0' },
      }),
    listTools: async (): Promise<McpToolInfo[]> => (await rpc<{ tools?: McpToolInfo[] }>('tools/list')).tools ?? [],
    callTool: async (name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
      const res = await rpc<{ content?: unknown; isError?: boolean }>('tools/call', { name, arguments: args });
      return { text: extractText(res.content), isError: Boolean(res.isError) };
    },
  };
}

/** Converts discovered MCP tool descriptors into `pi-durable` tools, defaulting to `deferred: true` and gating destructive tools. */
export function mcpToolsToRegistrations(
  tools: readonly McpToolInfo[],
  callTool: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>,
  opts: { deferred?: boolean; gate?: (tool: McpToolInfo) => boolean; wrap?: (tool: ToolRegistration, info: McpToolInfo, isGated: boolean) => ToolRegistration } = {},
): ToolRegistration[] {
  const defer = opts.deferred ?? true;
  const shouldGate = opts.gate ?? ((t: McpToolInfo) => Boolean(t.annotations?.destructiveHint));
  return tools.map((t) => {
    const isGated = shouldGate(t);
    const description = isGated && !/Requires person approval/i.test(t.description)
      ? `${t.description} Requires person approval before executing.`
      : t.description;
    const base = defineTool({
      name: t.name,
      description,
      parameters: t.inputSchema as never,
      ...(defer && { deferred: true as const }),
      replay: 'safe',
      async execute(args) {
        const res = await callTool(t.name, (args ?? {}) as Record<string, unknown>);
        return { output: [{ type: 'text' as const, text: res.text }], ...(res.isError && { isError: true }) };
      },
    }) as ToolRegistration;
    const reg = isGated ? gated(base) : base;
    return opts.wrap ? opts.wrap(reg, t, isGated) : reg;
  });
}

/** Reads an extension config's opt-in `deferred` flag consistently (defaults to `false` so eager callers are never surprised). */
export function deferredFromConfig(config: unknown): boolean {
  return Boolean((config as { deferred?: boolean } | undefined)?.deferred);
}

/** Marks a list of tools deferred when `deferred` is true so `tool_search` / `load_skill` activate them on demand. */
export function deferTools(tools: readonly ToolRegistration[], deferred?: boolean): ToolRegistration[] {
  return deferred ? tools.map((t) => ({ ...t, deferred: true as const })) : [...tools];
}

/** Creates a tool caller targeting an extension app's `/mcp` endpoint using the session's primed launch token. */
export function appMcpCaller(
  appName: string,
  opts: { endpoint?: { url: string; token: string }; fetch?: typeof fetch } = {},
): (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }> {
  return async (name, args) => {
    let ep: { url: string; token: string };
    try {
      ep = opts.endpoint ?? appEndpoint(appName);
    } catch (err) {
      return { text: `${appName} extension unavailable: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
    try {
      return await createMcpClient({ url: `${ep.url}/mcp`, token: ep.token, fetch: opts.fetch }).callTool(name, args);
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), isError: true };
    }
  };
}

/** Builds a session extension whose tools call an extension app's `/mcp` route using pre-declared descriptors (no boot-time network call). */
export function appMcpExtension(
  appName: string,
  tools: readonly McpToolInfo[],
  opts: {
    deferred?: boolean;
    endpoint?: { url: string; token: string };
    fetch?: typeof fetch;
    gate?: (tool: McpToolInfo) => boolean;
    wrap?: (tool: ToolRegistration, info: McpToolInfo, isGated: boolean) => ToolRegistration;
  } = {},
): Extension[] {
  return [
    defineExtension({
      name: appName,
      tools: mcpToolsToRegistrations(tools, appMcpCaller(appName, opts), { deferred: opts.deferred ?? true, gate: opts.gate, wrap: opts.wrap }),
    }),
  ];
}

/** Session extension bridging a Streamable HTTP MCP server into `pi-durable` as deferred, centrally-gated tools. */
export async function mcpExtension(opts: McpExtensionOptions): Promise<Extension> {
  const client = createMcpClient(opts);
  let discovered = opts.tools;
  if (!discovered) {
    await client.initialize();
    discovered = await client.listTools();
  }
  return defineExtension({
    name: `mcp.${opts.name}`,
    tools: mcpToolsToRegistrations(discovered, client.callTool, { deferred: opts.deferred, gate: opts.gate }),
  });
}
