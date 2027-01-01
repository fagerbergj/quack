import { join } from 'node:path';
import { appClient, jsonRes, tempDirs } from '@quack/sdk/testing';
import { createAutomationsService } from '../src/index.ts';

type AutomationsOpts = Parameters<typeof createAutomationsService>[0];
type ApiRes<T = Record<string, unknown>> = { status: number; type: string | null; allow: string | null; text: string; json: T };
type ApiFn = <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => Promise<ApiRes<T>>;

export const DAILY = { id: 'daily', agent: 'a', cron: '0 9 * * *', sessionKey: 'daily', input: 'go' };

export function createAutomationsHarness() {
  const dirs = tempDirs();
  const open: Array<() => Promise<void> | void> = [];

  function start(opts: Partial<AutomationsOpts> = {}) {
    const svc = createAutomationsService({
      distributorUrl: 'http://d',
      dbPath: ':memory:',
      now: () => new Date('2026-01-01T08:00:00Z'),
      fetch: async () => jsonRes({}, 202),
      ...opts,
    });
    const stop = async () => {
      const idx = open.indexOf(stop);
      if (idx >= 0) open.splice(idx, 1);
      await svc.stop();
    };
    open.push(stop);
    const client = appClient(svc);
    const api: ApiFn = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
      const r = await client.req<T>(method, path, body);
      return { status: r.status, type: r.headers.get('content-type'), allow: r.headers.get('allow'), text: r.text, json: r.json };
    };
    return { svc, api, stop };
  }

  return {
    start,
    dbFile: (prefix = 'sched-') => join(dirs.make(prefix), 'automations.db'),
    cleanup: async () => {
      for (const stop of open.splice(0)) await stop();
      dirs.cleanup();
    },
  };
}

export const putSchedule = <T = Record<string, unknown>>(api: ApiFn, { id, ...def }: { id: string } & Record<string, unknown>) =>
  api<T>('PUT', `/${encodeURIComponent(id)}`, def);

export const ev = (
  type: string,
  data: Record<string, unknown> = {},
  extra: Partial<{ seq: number; id: string; at: number; trust: 'public' | 'private' }> = {},
) => ({ seq: 1, id: `ev:${type}:${Math.random()}`, at: 1, ...extra, type, data });

export type MockDeliverable = { kind: string; ref?: string; url?: string; status?: 'open' | 'merged' | 'closed' | 'delivered'; deliveredAt?: string };
export type MockLabel = { path: string; source: 'rule' | 'model' | 'user'; rule?: string; locked?: boolean };
export type MockSession = {
  key: string;
  state: 'running' | 'idle' | 'stopped' | 'archived';
  pinned?: boolean;
  group?: string;
  pendingAsks?: number;
  createdAt?: string;
  lastActivity: string;
  ticket?: { ref: string; url?: string };
  expectedDeliverables?: MockDeliverable[];
  labels?: MockLabel[];
  labelSuggestions?: Array<{ path: string; reason: string }>;
  dismissedLabels?: string[];
};

function applyMockSessionPatch(row: MockSession, body: Record<string, unknown>) {
  if (body.state === 'archived' || body.state === 'stopped') row.state = body.state;
  for (const field of ['ticket', 'labels', 'labelSuggestions', 'dismissedLabels', 'expectedDeliverables'] as const) {
    if (field in body) (row as Record<string, unknown>)[field] = body[field] ?? undefined;
  }
}

export function makeMockSessionDistributor(initial: MockSession[]) {
  const map = new Map(initial.map((s) => [s.key, structuredClone(s)]));
  const patches: Array<{ key: string; body: Record<string, unknown> }> = [];
  const queries: string[] = [];

  const doFetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    if (u.pathname === '/sessions') {
      const q = u.searchParams.get('q') ?? '';
      queries.push(q);
      let rows = [...map.values()];
      const ticketMatch = /ticket\.ref:"([^"]+)"/.exec(q);
      if (ticketMatch) rows = rows.filter((r) => r.ticket?.ref === ticketMatch[1]);
      if (q.includes('NOT state:archived') || q.includes('-state:archived')) rows = rows.filter((r) => r.state !== 'archived');
      else if (q.includes('state:archived')) rows = rows.filter((r) => r.state === 'archived');
      if (q.includes('-state:running')) rows = rows.filter((r) => r.state !== 'running');
      if (q.includes('pendingAsks:0')) rows = rows.filter((r) => (r.pendingAsks ?? 0) === 0);
      if (q.includes('pinned:false')) rows = rows.filter((r) => r.pinned !== true);
      return jsonRes({ sessions: rows });
    }
    const m = /^\/sessions\/([^/]+)(\/invocations)?$/.exec(u.pathname);
    if (!m) return jsonRes({ detail: 'not found' }, 404);
    const key = decodeURIComponent(m[1]!);
    if (m[2] === '/invocations' && method === 'POST') {
      const existing = map.get(key);
      if (existing?.state === 'running') return jsonRes({ detail: 'session is busy' }, 409);
      if (!existing) map.set(key, { key, state: 'running', pinned: false, pendingAsks: 0, lastActivity: '2026-12-12T00:00:00.000Z' });
      return jsonRes({}, 202);
    }
    const row = map.get(key);
    if (method === 'GET') return row ? jsonRes(row, 200) : jsonRes({ detail: 'no such session' }, 404);
    if (method !== 'PATCH') return jsonRes({ detail: 'not found' }, 404);
    if (!row) return jsonRes({ detail: 'no such session' }, 404);
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    patches.push({ key, body });
    applyMockSessionPatch(row, body);
    return jsonRes(row, 200);
  }) as typeof fetch;

  return { map, patches, queries, doFetch };
}

export async function collectPages<T>(
  api: ApiFn,
  path: string,
  key: string,
  opts: { limit?: number; cursorField?: 'nextCursor' | 'nextPageToken'; paramForPage?: (page: number) => string } = {},
) {
  const { limit = 2, cursorField = 'nextCursor', paramForPage = () => 'cursor' } = opts;
  const items: T[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const q = cursor ? `?limit=${limit}&${paramForPage(pages)}=${encodeURIComponent(cursor)}` : `?limit=${limit}`;
    const res = await api<Record<string, unknown>>('GET', `${path}${q}`);
    items.push(...(res.json[key] as T[]));
    cursor = res.json[cursorField] as string | undefined;
    pages++;
  } while (cursor);
  return { items, pages };
}
