import { defineExtension, LiveDoc, type ConversationId, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { int, lit, obj, opt, str, union } from '@earendil-works/pi-schema';
import { appEndpoint, appMcpCaller, mcpToolsToRegistrations, type McpToolDef } from '@quack/sdk';
import type { SessionListItem } from './db.ts';
import type { ChunkWindow, SearchHit } from './search.ts';

export const MAX_SEARCH_CALLS_PER_TURN = 5;
export const MAX_READ_CALLS_PER_TURN = 6;

const SOURCE_KINDS = ['session', 'artifact', 'tool_result'] as const;
const searchCapMessage = (limit: number) =>
  `Search limit reached (${limit} search calls this turn). Read the chunks you already found with read_archive, or answer "Not on record." if nothing matched.`;
const readCapMessage = (limit: number) =>
  `Read limit reached (${limit} read_archive calls this turn). Synthesize your answer from what you have already read, or answer "Not on record." if the evidence is missing.`;

const okText = (text: string) => ({ output: [{ type: 'text' as const, text }] });

export type MemoryToolsOptions = {
  endpoint?: { url: string; token: string };
  fetch?: typeof fetch;
  maxSearchesPerTurn?: number;
  maxReadsPerTurn?: number;
  deferred?: boolean;
};

export type MemoryRequester = <T>(path: string, init?: RequestInit) => Promise<{ ok: true; data: T } | { ok: false; message: string }>;

/** Captures the primed memory app endpoint when present, deferring errors until a tool runs so offline evals can load. */
export function tryAppEndpoint(): { url: string; token: string } | undefined {
  try {
    return appEndpoint('memory');
  } catch {
    return undefined;
  }
}

export function memoryClient(opts: Pick<MemoryToolsOptions, 'endpoint' | 'fetch'> = {}): MemoryRequester {
  const primed = opts.endpoint ?? tryAppEndpoint();
  const doFetch = opts.fetch ?? fetch;
  return async <T>(path: string, init?: RequestInit): Promise<{ ok: true; data: T } | { ok: false; message: string }> => {
    let ep: { url: string; token: string };
    try {
      ep = primed ?? appEndpoint('memory');
    } catch (err) {
      return { ok: false, message: `Memory archive unavailable: ${err instanceof Error ? err.message : String(err)}` };
    }
    const headers = new Headers(init?.headers);
    if (ep.token) headers.set('authorization', `Bearer ${ep.token}`);
    if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const res = await doFetch(`${ep.url}${path}`, { ...init, headers });
    const data = (await res.json().catch(() => null)) as (T & { detail?: string; error?: string }) | null;
    if (!res.ok) return { ok: false, message: data?.detail ?? data?.error ?? `Memory archive returned HTTP ${res.status}` };
    return { ok: true, data: data as T };
  };
}

type TurnBudget = { run: unknown; searches: number; reads: number };

function formatSessions(sessions: readonly SessionListItem[]): string {
  if (!sessions.length) return 'No archived sessions matched.';
  return sessions
    .map((s) => {
      const kinds = s.artifactKinds.length ? s.artifactKinds.join(',') : s.sourceKinds.join(',');
      return `- ${s.sessionKey} | kind=${kinds || 'session'} | date=${s.date} | chunks=${s.chunks} | title=${s.title.slice(0, 100)}`;
    })
    .join('\n');
}

function formatSearchHits(hits: readonly SearchHit[], mode: 'session' | 'artifact' | 'tool_result'): string {
  if (!hits.length) return 'No archive matches found.';
  return hits
    .map((h) => {
      const meta = mode === 'artifact'
        ? `kind=${h.artifactKind ?? h.sourceKind} seal_date=${h.date} urls=${h.urlsCount}`
        : mode === 'tool_result'
          ? `tool=${h.artifactKind ?? 'tool'} date=${h.date}`
          : `date=${h.date}`;
      return `- session=${h.sessionKey} chunk=${h.chunkIdx} ${meta} heading="${h.heading}"\n  snippet: ${h.snippet}`;
    })
    .join('\n');
}

function formatWindow(w: ChunkWindow): string {
  const header = `Archive ${w.sessionKey} (chunks ${w.startIdx}..${w.endIdx} of 0..${w.totalChunks - 1}):`;
  const body = w.chunks.map((c) => {
    const reply = c.context ? `\nAssistant reply: ${c.context}` : '';
    const urls = c.urls.length ? `\nArchive URLs: ${c.urls.join(' | ')}` : '';
    return `--- [chunk ${c.chunkIdx}] heading="${c.heading}" date=${c.date} ---\n${c.text}${reply}${urls}`;
  });
  return [header, ...body].join('\n\n');
}

type ToolApi = {
  conversationId: ConversationId;
  snapshot: (doc: typeof LiveDoc, id: ConversationId, ctx: never) => Promise<{ run?: { inputs?: unknown[] } } | undefined>;
};

const READ_ONLY = { readOnlyHint: true } as const;
const searchInputSchema = (extra: Record<string, ReturnType<typeof opt>>) =>
  obj({
    query: str({ minLength: 1, description: 'Search query' }),
    ...extra,
    after: opt(str({ description: 'Optional inclusive start date filter (YYYY-MM-DD)' })),
    before: opt(str({ description: 'Optional inclusive end date filter (YYYY-MM-DD)' })),
    limit: opt(int({ minimum: 1, maximum: 10, description: 'Max hits to return (default 6)' })),
  }, { open: true }) as unknown as Record<string, unknown>;

/** Builds the MCP tool definitions served by `/apps/memory/mcp` and shared with local session wiring. */
export function memoryMcpTools(request: MemoryRequester): McpToolDef[] {
  const runSearch = async (sourceKind: 'session' | 'artifact' | 'tool_result', args: Record<string, unknown>) => {
    const kindFilter = sourceKind === 'tool_result' ? args.tool_name : args.artifact_kind;
    const body = {
      query: args.query,
      mode: 'rrf',
      sourceKind,
      ...(args.session_key ? { sessionKey: args.session_key } : {}),
      ...(kindFilter ? { artifactKind: kindFilter } : {}),
      ...(args.after ? { after: args.after } : {}),
      ...(args.before ? { before: args.before } : {}),
      limit: args.limit ?? 6,
    };
    const res = await request<{ hits: SearchHit[] }>('/search', { method: 'POST', body: JSON.stringify(body) });
    return res.ok ? { text: formatSearchHits(res.data.hits, sourceKind) } : { text: res.message, isError: true };
  };

  return [
    {
      name: 'list_sessions',
      description: 'List archived past sessions and sealed artifacts with session_key, kind, date, chunk count, and title. Use to inventory past reports, notes, or Sleeper weeks.',
      inputSchema: obj({
        filter: opt(str({ description: 'Optional substring filter matching key, title, agent, kind, or date' })),
        kind: opt(union(SOURCE_KINDS.map((k) => lit(k)), { description: 'Filter to "session", "artifact", or "tool_result"' })),
        limit: opt(int({ minimum: 1, maximum: 100, description: 'Max items to return (default 50)' })),
      }, { open: true }) as unknown as Record<string, unknown>,
      annotations: READ_ONLY,
      async execute(args) {
        const qs = new URLSearchParams();
        if (typeof args.filter === 'string' && args.filter) qs.set('filter', args.filter);
        if (typeof args.kind === 'string' && args.kind) qs.set('sourceKind', args.kind);
        if (args.limit !== undefined) qs.set('limit', String(args.limit as number));
        const query = qs.toString();
        const res = await request<{ sessions: SessionListItem[] }>(`/sessions${query ? `?${query}` : ''}`);
        return res.ok ? { text: formatSessions(res.data.sessions) } : { text: res.message, isError: true };
      },
    },
    {
      name: 'search_sessions',
      description: 'Hybrid semantic + full-text search across archived personal chat sessions (home chats and interactive Sleeper follow-ups). Supports optional session_key (e.g. "home:main" to search your own earlier turns) and after/before (YYYY-MM-DD) date filters. Returns compact pointers with per-turn dates (prefer newer dates when hits conflict); follow up with read_archive for full verbatim text and paired assistant replies.',
      inputSchema: searchInputSchema({ session_key: opt(str({ description: 'Optional session key filter (e.g. "home:main") to search within one session' })) }),
      annotations: READ_ONLY,
      execute: (args) => runSearch('session', args),
    },
    {
      name: 'search_artifacts',
      description: 'Hybrid semantic + full-text search across sealed artifacts (research.report, remarkable.transcript, sleeper.cards). Supports optional artifact_kind and after/before (YYYY-MM-DD) date filters. Returns compact pointers, seal dates (prefer newer dates when hits conflict), and URL counts; call read_archive for verbatim text and archived source URLs.',
      inputSchema: searchInputSchema({ artifact_kind: opt(str({ description: 'Optional artifact kind filter, e.g. research.report, remarkable.transcript, sleeper.cards' })) }),
      annotations: READ_ONLY,
      execute: (args) => runSearch('artifact', args),
    },
    {
      name: 'search_tool_results',
      description: 'Hybrid semantic + full-text search across archived tool outputs and tool errors from past sessions (bash, web_search, checkout_pr, gmail_*, deliver, etc.). Supports optional tool_name, session_key, and after/before (YYYY-MM-DD) filters; follow up with read_archive for verbatim context.',
      inputSchema: searchInputSchema({
        tool_name: opt(str({ description: 'Optional tool name filter, e.g. bash, web_search, checkout_pr, gmail_search' })),
        session_key: opt(str({ description: 'Optional session key filter to search within one session' })),
      }),
      annotations: READ_ONLY,
      execute: (args) => runSearch('tool_result', args),
    },
    {
      name: 'read_archive',
      description: 'Read full verbatim chunks [start_idx..end_idx] (up to 5 chunks), paired assistant replies for session turns, and archived source URLs from an archived session_key.',
      inputSchema: obj({
        session_key: str({ minLength: 1, description: 'Session key returned by list_sessions, search_sessions, or search_artifacts' }),
        start_idx: int({ minimum: 0, description: 'Starting chunk index (0-based)' }),
        end_idx: opt(int({ minimum: 0, description: 'Optional inclusive ending chunk index (capped at start_idx + 4)' })),
      }, { open: true }) as unknown as Record<string, unknown>,
      annotations: READ_ONLY,
      async execute(args) {
        const qs = new URLSearchParams({ start: String(args.start_idx as number) });
        if (args.end_idx !== undefined) qs.set('end', String(args.end_idx as number));
        const key = typeof args.session_key === 'string' ? args.session_key : '';
        const res = await request<ChunkWindow>(`/sessions/${encodeURIComponent(key)}/chunks?${qs}`);
        return res.ok ? { text: formatWindow(res.data) } : { text: res.message, isError: true };
      },
    },
  ];
}

/** Builds the 5 read-only closed-loop archive tools with hard per-turn caps on search and read calls. */
export function memoryTools(opts: MemoryToolsOptions = {}): ToolRegistration[] {
  const request = memoryClient(opts);
  const maxSearches = opts.maxSearchesPerTurn ?? MAX_SEARCH_CALLS_PER_TURN;
  const maxReads = opts.maxReadsPerTurn ?? MAX_READ_CALLS_PER_TURN;
  const budgets = new Map<ConversationId, TurnBudget>();

  async function consumeBudget(kind: 'searches' | 'reads', api: ToolApi, ctx: unknown): Promise<boolean> {
    const live = await api.snapshot(LiveDoc, api.conversationId, ctx as never).catch(() => undefined);
    const run = live?.run?.inputs?.[0] ?? '__default__';
    const prior = budgets.get(api.conversationId);
    const state: TurnBudget = prior && prior.run === run ? prior : { run, searches: 0, reads: 0 };
    const limit = kind === 'searches' ? maxSearches : maxReads;
    if (state[kind] >= limit) return false;
    state[kind]++;
    budgets.set(api.conversationId, state);
    return true;
  }

  const defer = Boolean(opts.deferred);
  const defs = memoryMcpTools(request);
  const byName = new Map(defs.map((d) => [d.name, d]));
  const mcpCall = appMcpCaller('memory', opts);
  const callTool = (name: string, args: Record<string, unknown>) => (defer ? mcpCall(name, args) : byName.get(name)!.execute(args));

  return mcpToolsToRegistrations(defs, callTool, {
    deferred: defer,
    wrap: (reg, info) => {
      const budgetKind = info.name === 'read_archive'
        ? 'reads'
        : info.name === 'search_sessions' || info.name === 'search_artifacts' || info.name === 'search_tool_results'
          ? 'searches'
          : undefined;
      if (!budgetKind) return reg;
      const capMsg = budgetKind === 'reads' ? readCapMessage(maxReads) : searchCapMessage(maxSearches);
      return {
        ...reg,
        async execute(args, api, ctx) {
          if (!(await consumeBudget(budgetKind, api as unknown as ToolApi, ctx))) return okText(capMsg);
          return reg.execute(args, api, ctx);
        },
      };
    },
  });
}

/** Session extension exposing the 5 read-only archive search tools. */
export const memorySessionExtensions = (opts: MemoryToolsOptions = {}): Extension[] => [
  defineExtension({ name: 'memory', tools: memoryTools(opts) as never }),
];
