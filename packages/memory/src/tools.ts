import { defineExtension, defineTool, LiveDoc, type ConversationId, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { int, lit, obj, opt, str, union } from '@earendil-works/pi-schema';
import { appEndpoint } from '@quack/sdk';
import type { SessionListItem } from './db.ts';
import type { ChunkWindow, SearchHit } from './search.ts';

export const MAX_SEARCH_CALLS_PER_TURN = 5;
export const MAX_READ_CALLS_PER_TURN = 6;

const SOURCE_KINDS = ['session', 'artifact'] as const;
const searchCapMessage = (limit: number) =>
  `Search limit reached (${limit} search calls this turn). Read the chunks you already found with read_archive, or answer "Not on record." if nothing matched.`;
const readCapMessage = (limit: number) =>
  `Read limit reached (${limit} read_archive calls this turn). Synthesize your answer from what you have already read, or answer "Not on record." if the evidence is missing.`;

const okText = (text: string) => ({ output: [{ type: 'text' as const, text }] });
const errText = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

export type MemoryToolsOptions = {
  endpoint?: { url: string; token: string };
  fetch?: typeof fetch;
  maxSearchesPerTurn?: number;
  maxReadsPerTurn?: number;
};

/** Captures the primed memory app endpoint when present, deferring errors until a tool runs so offline evals can load. */
export function tryAppEndpoint(): { url: string; token: string } | undefined {
  try {
    return appEndpoint('memory');
  } catch {
    return undefined;
  }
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

function formatSearchHits(hits: readonly SearchHit[], includeKind: boolean): string {
  if (!hits.length) return 'No archive matches found.';
  return hits
    .map((h) => {
      const meta = includeKind
        ? `kind=${h.artifactKind ?? h.sourceKind} seal_date=${h.date} urls=${h.urlsCount}`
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

/** Builds the 4 read-only closed-loop archive tools with hard per-turn caps on search and read calls. */
export function memoryTools(opts: MemoryToolsOptions = {}): ToolRegistration[] {
  const primed = opts.endpoint ?? tryAppEndpoint();
  const doFetch = opts.fetch ?? fetch;
  const maxSearches = opts.maxSearchesPerTurn ?? MAX_SEARCH_CALLS_PER_TURN;
  const maxReads = opts.maxReadsPerTurn ?? MAX_READ_CALLS_PER_TURN;
  const budgets = new Map<ConversationId, TurnBudget>();

  async function request<T>(path: string, init?: RequestInit): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
    let ep: { url: string; token: string };
    try {
      ep = primed ?? appEndpoint('memory');
    } catch (err) {
      return { ok: false, message: `Memory archive unavailable: ${err instanceof Error ? err.message : String(err)}` };
    }
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${ep.token}`);
    if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const res = await doFetch(`${ep.url}${path}`, { ...init, headers });
    const data = (await res.json().catch(() => null)) as (T & { detail?: string; error?: string }) | null;
    if (!res.ok) return { ok: false, message: data?.detail ?? data?.error ?? `Memory archive returned HTTP ${res.status}` };
    return { ok: true, data: data as T };
  }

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

  async function runSearch(
    sourceKind: 'session' | 'artifact',
    args: { query: string; limit?: number; session_key?: string; artifact_kind?: string; after?: string; before?: string },
    api: ToolApi,
    ctx: unknown,
  ) {
    if (!(await consumeBudget('searches', api, ctx))) return okText(searchCapMessage(maxSearches));
    const body = {
      query: args.query,
      mode: 'rrf',
      sourceKind,
      ...(args.session_key ? { sessionKey: args.session_key } : {}),
      ...(args.artifact_kind ? { artifactKind: args.artifact_kind } : {}),
      ...(args.after ? { after: args.after } : {}),
      ...(args.before ? { before: args.before } : {}),
      limit: args.limit ?? 6,
    };
    const res = await request<{ hits: SearchHit[] }>('/search', { method: 'POST', body: JSON.stringify(body) });
    return res.ok ? okText(formatSearchHits(res.data.hits, sourceKind === 'artifact')) : errText(res.message);
  }

  const tools = [
    defineTool({
      name: 'list_sessions',
      description: 'List archived past sessions and sealed artifacts with session_key, kind, date, chunk count, and title. Use to inventory past reports, notes, or Sleeper weeks.',
      parameters: obj({
        filter: opt(str({ description: 'Optional substring filter matching key, title, agent, kind, or date' })),
        kind: opt(union(SOURCE_KINDS.map((k) => lit(k)), { description: 'Filter to "session" or "artifact"' })),
        limit: opt(int({ minimum: 1, maximum: 100, description: 'Max items to return (default 50)' })),
      }, { open: true }),
      replay: 'safe',
      async execute(args) {
        const qs = new URLSearchParams();
        if (args.filter) qs.set('filter', args.filter);
        if (args.kind) qs.set('sourceKind', args.kind);
        if (args.limit !== undefined) qs.set('limit', String(args.limit));
        const query = qs.toString();
        const res = await request<{ sessions: SessionListItem[] }>(`/sessions${query ? `?${query}` : ''}`);
        return res.ok ? okText(formatSessions(res.data.sessions)) : errText(res.message);
      },
    }),
    defineTool({
      name: 'search_sessions',
      description: 'Hybrid semantic + full-text search across archived personal chat sessions (home chats and interactive Sleeper follow-ups). Supports optional session_key (e.g. "home:main" to search your own earlier turns) and after/before (YYYY-MM-DD) date filters. Returns compact pointers with per-turn dates (prefer newer dates when hits conflict); follow up with read_archive for full verbatim text and paired assistant replies.',
      parameters: obj({
        query: str({ minLength: 1, description: 'Search query' }),
        session_key: opt(str({ description: 'Optional session key filter (e.g. "home:main") to search within one session' })),
        after: opt(str({ description: 'Optional inclusive start date filter (YYYY-MM-DD)' })),
        before: opt(str({ description: 'Optional inclusive end date filter (YYYY-MM-DD)' })),
        limit: opt(int({ minimum: 1, maximum: 10, description: 'Max hits to return (default 6)' })),
      }, { open: true }),
      replay: 'safe',
      execute: (args, api, ctx) => runSearch('session', args, api, ctx),
    }),
    defineTool({
      name: 'search_artifacts',
      description: 'Hybrid semantic + full-text search across sealed artifacts (research.report, remarkable.transcript, sleeper.cards). Supports optional artifact_kind and after/before (YYYY-MM-DD) date filters. Returns compact pointers, seal dates (prefer newer dates when hits conflict), and URL counts; call read_archive for verbatim text and archived source URLs.',
      parameters: obj({
        query: str({ minLength: 1, description: 'Search query' }),
        artifact_kind: opt(str({ description: 'Optional artifact kind filter, e.g. research.report, remarkable.transcript, sleeper.cards' })),
        after: opt(str({ description: 'Optional inclusive start date filter (YYYY-MM-DD)' })),
        before: opt(str({ description: 'Optional inclusive end date filter (YYYY-MM-DD)' })),
        limit: opt(int({ minimum: 1, maximum: 10, description: 'Max hits to return (default 6)' })),
      }, { open: true }),
      replay: 'safe',
      execute: (args, api, ctx) => runSearch('artifact', args, api, ctx),
    }),
    defineTool({
      name: 'read_archive',
      description: 'Read full verbatim chunks [start_idx..end_idx] (up to 5 chunks), paired assistant replies for session turns, and archived source URLs from an archived session_key.',
      parameters: obj({
        session_key: str({ minLength: 1, description: 'Session key returned by list_sessions, search_sessions, or search_artifacts' }),
        start_idx: int({ minimum: 0, description: 'Starting chunk index (0-based)' }),
        end_idx: opt(int({ minimum: 0, description: 'Optional inclusive ending chunk index (capped at start_idx + 4)' })),
      }, { open: true }),
      replay: 'safe',
      async execute(args, api, ctx) {
        if (!(await consumeBudget('reads', api, ctx))) return okText(readCapMessage(maxReads));
        const qs = new URLSearchParams({ start: String(args.start_idx) });
        if (args.end_idx !== undefined) qs.set('end', String(args.end_idx));
        const res = await request<ChunkWindow>(`/sessions/${encodeURIComponent(args.session_key)}/chunks?${qs}`);
        return res.ok ? okText(formatWindow(res.data)) : errText(res.message);
      },
    }),
  ];
  return tools as unknown as ToolRegistration[];
}

/** Session extension exposing the 4 read-only archive search tools. */
export const memorySessionExtensions = (opts: MemoryToolsOptions = {}): Extension[] => [
  defineExtension({ name: 'memory', tools: memoryTools(opts) as never }),
];
