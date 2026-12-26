import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SessionNamingContext } from '../../extension.ts';
import { stepLabel } from '../../step.ts';
import type { ArchiveChunk, ArchivedSession, BackfillStatus, MemoryStats, SearchHit, SessionChunksResponse } from './api.ts';
import { Memory } from './Memory.tsx';

type FetchCall = { method: string; url: string; body?: unknown };

const idleBackfill = (over: Partial<BackfillStatus> = {}): BackfillStatus => ({
  running: false,
  scanned: 0,
  indexed: 0,
  skipped: 0,
  errors: 0,
  startedAt: null,
  finishedAt: null,
  lastError: null,
  ...over,
});

const makeStats = (over: Partial<MemoryStats> = {}): MemoryStats => ({
  totalChunks: 795,
  totalSessions: 22,
  sessionChunks: 420,
  artifactChunks: 375,
  artifactsByKind: { 'research.report': 18, 'remarkable.transcript': 4 },
  excludedSessions: 0,
  dbBytes: Math.round(11.5 * 1024 * 1024),
  backfill: idleBackfill(),
  ...over,
});

const makeSession = (key: string, over: Partial<ArchivedSession> = {}): ArchivedSession => ({
  sessionKey: key,
  agent: 'researcher',
  title: `Session ${key}`,
  updatedAt: 1_760_000_000_000,
  date: '2026-11-18',
  chunks: 12,
  sourceKinds: ['session', 'artifact'],
  artifactKinds: ['research.report'],
  excluded: false,
  ...over,
});

const makeHit = (id: string, over: Partial<SearchHit> = {}): SearchHit => ({
  id,
  sessionKey: 'research:auth-1',
  chunkIdx: 3,
  sourceKind: 'artifact',
  artifactKind: 'research.report',
  title: 'Auth architecture notes',
  heading: 'Token refresh flow',
  date: '2026-11-18',
  snippet: 'Refresh tokens rotate on every silent renewal with a 30s grace window.',
  urlsCount: 4,
  urls: [
    'https://docs.example.com/auth/tokens',
    'https://rfc.example.org/oauth2',
    'https://sec.example.dev/rotation',
    'https://blog.example.net/grace-window',
  ],
  score: 0.92,
  ...over,
});

const makeChunkSeries = (count: number, overrides: Record<number, Partial<ArchiveChunk>> = {}): ArchiveChunk[] =>
  Array.from({ length: count }, (_, chunkIdx) => ({
    chunkIdx,
    sourceKind: 'artifact',
    artifactKind: 'research.report',
    title: 'Auth architecture notes',
    heading: `Section ${chunkIdx}`,
    date: '2026-11-18',
    text: `Verbatim body for chunk ${chunkIdx}.`,
    urls: [],
    ...overrides[chunkIdx],
  }));

// Mirrors the backend clamp (at most 5 chunks per read: end <= start + 4).
function serveClampedChunks(sessionKey: string, all: ArchiveChunk[], params: URLSearchParams): SessionChunksResponse {
  const totalChunks = all.length;
  const rawStart = Math.max(0, Number(params.get('start') ?? 0));
  const rawEnd = Number(params.get('end') ?? rawStart + 4);
  const startIdx = Math.min(rawStart, Math.max(0, totalChunks - 1));
  const clampedEnd = totalChunks === 0 ? -1 : Math.min(totalChunks - 1, Math.max(startIdx, rawEnd), startIdx + 4);
  return {
    sessionKey,
    totalChunks,
    startIdx,
    endIdx: clampedEnd,
    chunks: totalChunks === 0 ? [] : all.slice(startIdx, clampedEnd + 1),
  };
}

const DEFAULT_CHUNKS = makeChunkSeries(6, {
  2: { heading: 'Background', text: 'Earlier context chunk before the match.' },
  3: {
    heading: 'Token refresh flow',
    text: 'Full verbatim chunk text explaining token rotation.',
    urls: ['https://docs.example.com/auth/tokens'],
  },
});

function createMockServer(opts: {
  stats?: () => MemoryStats;
  sessions?: (params: URLSearchParams) => ArchivedSession[];
  search?: (body: Record<string, unknown>) => SearchHit[];
  chunks?: (key: string, params: URLSearchParams) => SessionChunksResponse;
  onBackfill?: () => BackfillStatus;
  onExclude?: (key: string) => void;
  onRestore?: (key: string) => void;
} = {}) {
  const calls: FetchCall[] = [];
  const jsonRes = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const rawUrl = String(input);
      const method = init?.method ?? 'GET';
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url: rawUrl, body: parsedBody });
      const u = new URL(rawUrl, 'http://localhost/');

      if (method === 'GET' && u.pathname === '/apps/memory/stats') {
        return jsonRes(opts.stats ? opts.stats() : makeStats());
      }
      if (method === 'GET' && u.pathname === '/apps/memory/sessions') {
        const list = opts.sessions ? opts.sessions(u.searchParams) : [];
        return jsonRes({ sessions: list });
      }
      if (method === 'POST' && u.pathname === '/apps/memory/search') {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        const hits = opts.search ? opts.search(body) : [];
        return jsonRes({ query: typeof body.query === 'string' ? body.query : '', mode: body.mode ?? 'rrf', hits });
      }
      if (method === 'POST' && u.pathname === '/apps/memory/backfill') {
        const status = opts.onBackfill ? opts.onBackfill() : idleBackfill({ running: true, scanned: 5, indexed: 3, skipped: 2 });
        return jsonRes(status, 202);
      }
      const chunksMatch = /^\/apps\/memory\/sessions\/([^/]+)\/chunks$/.exec(u.pathname);
      if (method === 'GET' && chunksMatch) {
        const key = decodeURIComponent(chunksMatch[1]!);
        return jsonRes(opts.chunks ? opts.chunks(key, u.searchParams) : serveClampedChunks(key, DEFAULT_CHUNKS, u.searchParams));
      }
      const restoreMatch = /^\/apps\/memory\/sessions\/([^/]+)\/restore$/.exec(u.pathname);
      if (method === 'POST' && restoreMatch) {
        const key = decodeURIComponent(restoreMatch[1]!);
        opts.onRestore?.(key);
        return jsonRes({ ok: true, sessionKey: key, excluded: false });
      }
      const excludeMatch = /^\/apps\/memory\/sessions\/([^/]+)$/.exec(u.pathname);
      if (method === 'DELETE' && excludeMatch) {
        const key = decodeURIComponent(excludeMatch[1]!);
        opts.onExclude?.(key);
        return jsonRes({ ok: true, sessionKey: key, excluded: true });
      }
      return jsonRes({ error: `Unhandled ${method} ${u.pathname}` }, 404);
    }),
  );
  return { calls };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Memory page', () => {
  test('renders stats summary, archived sessions list, and inline chunk inspection', async () => {
    const user = userEvent.setup();
    const api = createMockServer({
      stats: () => makeStats(),
      sessions: () => [
        makeSession('research:auth-1', { title: 'Auth architecture', chunks: 14, artifactKinds: ['research.report'] }),
        makeSession('remarkable:standup', {
          title: 'Standup notes',
          agent: 'remarkable',
          chunks: 5,
          sourceKinds: ['artifact'],
          artifactKinds: ['remarkable.transcript'],
        }),
      ],
      chunks: (key, params) => serveClampedChunks(key, DEFAULT_CHUNKS, params),
    });

    render(<Memory rows={undefined} />);

    expect(await screen.findByText('795 chunks')).toBeInTheDocument();
    expect(screen.getByText('22 sessions')).toBeInTheDocument();
    expect(screen.getByText('11.5 MB')).toBeInTheDocument();
    const authLink = screen.getByRole('link', { name: 'Auth architecture' });
    expect(authLink).toHaveAttribute('href', '#/s/research%3Aauth-1');
    expect(screen.getByRole('link', { name: 'Standup notes' })).toHaveAttribute('href', '#/s/remarkable%3Astandup');
    const authRow = authLink.closest('li')!;
    expect(within(authRow).getByText('14 chunks')).toBeInTheDocument();
    expect(within(authRow).getByText('researcher')).toBeInTheDocument();
    expect(within(authRow).getByText('Report')).toBeInTheDocument();
    const standupRow = screen.getByRole('link', { name: 'Standup notes' }).closest('li')!;
    expect(within(standupRow).getByText('5 chunks')).toBeInTheDocument();
    expect(within(standupRow).getByText('remarkable')).toBeInTheDocument();
    expect(within(standupRow).getByText('Note')).toBeInTheDocument();
    expect(screen.queryByText('Session')).toBeNull();
    // Unfiltered list below the 50-session limit shows its own count rather than "2 of 22".
    expect(screen.getByRole('heading', { name: 'Archived sessions 2' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Actions for Standup notes' }));
    await user.click(screen.getByRole('menuitem', { name: 'Inspect chunks' }));

    expect(await screen.findByText('Full verbatim chunk text explaining token rotation.')).toBeInTheDocument();
    expect(api.calls.some((c) => c.method === 'GET' && c.url === 'apps/memory/sessions/remarkable%3Astandup/chunks?start=0&end=4')).toBe(true);
  });

  test('renders optional assistant reply context in ChunkViewer when present and omits it when empty', async () => {
    const user = userEvent.setup();
    const chatChunks = makeChunkSeries(2, {
      0: {
        sourceKind: 'session',
        artifactKind: null,
        heading: 'Owner turn 1',
        text: 'What switch did we pick for the 24U rack?',
        context: 'We selected the Omada SG3218XP-M2 with 10G SFP+ uplinks.',
      },
      1: {
        sourceKind: 'session',
        artifactKind: null,
        heading: 'Owner turn 2',
        text: 'Sounds good, ordering it today.',
        context: '',
      },
    });
    createMockServer({
      stats: () => makeStats(),
      sessions: () => [makeSession('home:main', { title: 'Home Chat', agent: 'quack', chunks: 2, sourceKinds: ['session'], artifactKinds: [] })],
      chunks: (key, params) => serveClampedChunks(key, chatChunks, params),
    });

    render(<Memory rows={undefined} />);
    await screen.findByRole('link', { name: 'Home Chat' });

    await user.click(screen.getByRole('button', { name: 'Actions for Home Chat' }));
    await user.click(screen.getByRole('menuitem', { name: 'Inspect chunks' }));

    expect(await screen.findByText('What switch did we pick for the 24U rack?')).toBeInTheDocument();
    expect(screen.getByText('We selected the Omada SG3218XP-M2 with 10G SFP+ uplinks.')).toBeInTheDocument();
    expect(screen.getAllByText('Assistant reply')).toHaveLength(1);
  });

  test('paginates More chunks and Earlier chunks by shifting the 5-chunk window under server clamping', async () => {
    const user = userEvent.setup();
    const twelveChunks = makeChunkSeries(12);
    const api = createMockServer({
      stats: () => makeStats(),
      sessions: () => [makeSession('research:long', { title: 'Long report', chunks: 12 })],
      chunks: (key, params) => serveClampedChunks(key, twelveChunks, params),
    });

    render(<Memory rows={undefined} />);
    await screen.findByRole('link', { name: 'Long report' });

    await user.click(screen.getByRole('button', { name: 'Actions for Long report' }));
    await user.click(screen.getByRole('menuitem', { name: 'Inspect chunks' }));

    expect(await screen.findByText('Showing chunks 0–4 of 12')).toBeInTheDocument();
    expect(screen.getByText('Verbatim body for chunk 0.')).toBeInTheDocument();
    expect(screen.getByText('Verbatim body for chunk 4.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Earlier chunks' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'More chunks' }));
    expect(await screen.findByText('Showing chunks 5–9 of 12')).toBeInTheDocument();
    expect(screen.getByText('Verbatim body for chunk 5.')).toBeInTheDocument();
    expect(screen.getByText('Verbatim body for chunk 9.')).toBeInTheDocument();
    expect(screen.queryByText('Verbatim body for chunk 0.')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'More chunks' }));
    expect(await screen.findByText('Showing chunks 10–11 of 12')).toBeInTheDocument();
    expect(screen.getByText('Verbatim body for chunk 10.')).toBeInTheDocument();
    expect(screen.getByText('Verbatim body for chunk 11.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More chunks' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Earlier chunks' }));
    expect(await screen.findByText('Showing chunks 5–9 of 12')).toBeInTheDocument();
    expect(screen.getByText('Verbatim body for chunk 5.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Earlier chunks' }));
    expect(await screen.findByText('Showing chunks 0–4 of 12')).toBeInTheDocument();
    expect(screen.getByText('Verbatim body for chunk 0.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Earlier chunks' })).toBeNull();

    const chunkUrls = api.calls.filter((c) => c.url.includes('/chunks')).map((c) => c.url);
    expect(chunkUrls).toEqual([
      'apps/memory/sessions/research%3Along/chunks?start=0&end=4',
      'apps/memory/sessions/research%3Along/chunks?start=5&end=9',
      'apps/memory/sessions/research%3Along/chunks?start=10&end=14',
      'apps/memory/sessions/research%3Along/chunks?start=5&end=9',
      'apps/memory/sessions/research%3Along/chunks?start=0&end=4',
    ]);
  });

  test('renders empty archive state, triggers backfill, and polls until completion', async () => {
    const user = userEvent.setup();
    let currentStats = makeStats({
      totalChunks: 0,
      totalSessions: 0,
      sessionChunks: 0,
      artifactChunks: 0,
      artifactsByKind: {},
      dbBytes: 0,
      backfill: idleBackfill(),
    });
    let currentSessions: ArchivedSession[] = [];
    let pollCount = 0;

    const api = createMockServer({
      stats: () => {
        if (currentStats.backfill.running) {
          pollCount += 1;
          if (pollCount >= 1) {
            currentStats = makeStats({
              totalChunks: 12,
              totalSessions: 1,
              artifactsByKind: { 'research.report': 1 },
              dbBytes: 2048,
              backfill: idleBackfill({ running: false, scanned: 10, indexed: 1, skipped: 9 }),
            });
            currentSessions = [makeSession('research:new', { title: 'Backfilled report' })];
          }
        }
        return currentStats;
      },
      sessions: () => currentSessions,
      onBackfill: () => {
        const running = idleBackfill({ running: true, scanned: 4, indexed: 2, skipped: 2 });
        currentStats = { ...currentStats, backfill: running };
        return running;
      },
    });

    render(<Memory rows={undefined} />);

    expect(await screen.findByText('Archive is empty')).toBeInTheDocument();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

    await user.click(screen.getByRole('button', { name: 'Backfill archive' }));

    expect(api.calls.some((c) => c.method === 'POST' && c.url === 'apps/memory/backfill')).toBe(true);
    expect(await screen.findByRole('status')).toHaveTextContent('Backfilling archive: scanned 4, indexed 2, skipped 2…');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });

    expect(await screen.findByRole('link', { name: 'Backfilled report' })).toBeInTheDocument();
    expect(screen.queryByText(/Backfilling archive:/)).toBeNull();
  });

  test('handles 404 gracefully when the memory extension is not mounted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'no such app' }), { status: 404 })),
    );

    render(<Memory rows={undefined} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Memory archive is not connected.');
    expect(screen.queryByPlaceholderText(/Search past sessions/i)).toBeNull();
  });

  test('searches across modes and scopes, renders hydrated URLs, and expands Read context', async () => {
    const user = userEvent.setup();
    const hit = makeHit('hit-1');
    const api = createMockServer({
      stats: () => makeStats(),
      sessions: () => [makeSession('research:auth-1', { title: 'Auth architecture' })],
      search: (body) => (body.query === 'missing' ? [] : [hit]),
    });

    render(<Memory rows={undefined} />);
    await screen.findByRole('link', { name: 'Auth architecture' });

    const input = screen.getByRole('searchbox', { name: 'Search archive' });
    await user.type(input, 'token rotation');
    const searchBtn = screen.getByRole('button', { name: 'Search' });
    expect(searchBtn.textContent?.trim()).toBe('');
    await user.click(searchBtn);

    expect(await screen.findByText('Token refresh flow')).toBeInTheDocument();
    const snippetEl = screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === 'Refresh tokens rotate on every silent renewal with a 30s grace window.');
    expect(snippetEl).toBeInTheDocument();
    const marks = Array.from(snippetEl.querySelectorAll('mark')).map((m) => m.textContent);
    expect(marks).toEqual(['token']);

    const firstUrl = screen.getByRole('link', { name: 'docs.example.com/auth/tokens' });
    expect(firstUrl).toHaveAttribute('href', 'https://docs.example.com/auth/tokens');
    expect(firstUrl).toHaveAttribute('target', '_blank');
    expect(firstUrl).toHaveAttribute('rel', 'noreferrer');
    const moreUrlsBtn = screen.getByRole('button', { name: '+1 more' });
    expect(moreUrlsBtn).toBeInTheDocument();
    expect(moreUrlsBtn.className).toContain('min-h-7');

    await user.click(screen.getByRole('button', { name: '+1 more' }));
    expect(screen.getByRole('link', { name: 'blog.example.net/grace-window' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Read context' }));
    expect(await screen.findByText('Full verbatim chunk text explaining token rotation.')).toBeInTheDocument();
    expect(api.calls.some((c) => c.method === 'GET' && c.url === 'apps/memory/sessions/research%3Aauth-1/chunks?start=2&end=5')).toBe(true);

    // Switching mode and scope inside the filter panel re-runs search with the updated parameters.
    await user.click(screen.getByRole('button', { name: 'Filter memory' }));
    const modeGroup = screen.getByRole('group', { name: 'Search mode' });
    const scopeGroup = screen.getByRole('group', { name: 'Archive scope' });
    await user.click(within(modeGroup).getByRole('button', { name: 'Keyword' }));
    await user.click(within(scopeGroup).getByRole('button', { name: 'Artifacts' }));
    await user.click(within(modeGroup).getByRole('button', { name: 'Semantic' }));

    // Collapsing the filter panel exposes removable active filter pills.
    await user.click(screen.getByRole('button', { name: 'Filter memory (2 active)' }));
    expect(screen.getByRole('button', { name: 'Remove filter: Scope: Artifacts' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove filter: Mode: Semantic' })).toBeInTheDocument();

    const searchBodies = api.calls.filter((c) => c.method === 'POST' && c.url === 'apps/memory/search').map((c) => c.body);
    expect(searchBodies).toEqual([
      { query: 'token rotation', mode: 'rrf' },
      { query: 'token rotation', mode: 'fts' },
      { query: 'token rotation', mode: 'fts', sourceKind: 'artifact' },
      { query: 'token rotation', mode: 'vector', sourceKind: 'artifact' },
    ]);

    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByRole('region', { name: 'Archived sessions' })).toBeInTheDocument();
  });

  test('excludes a session via ActionMenu and restores it via UndoBanner', async () => {
    const user = userEvent.setup();
    let sessions = [
      makeSession('research:keep', { title: 'Keep me' }),
      makeSession('research:drop', { title: 'Drop me' }),
    ];

    const api = createMockServer({
      stats: () => makeStats({ excludedSessions: sessions.filter((s) => s.excluded).length }),
      sessions: (params) => {
        const includeExcluded = params.get('includeExcluded') === 'true';
        return includeExcluded ? sessions : sessions.filter((s) => !s.excluded);
      },
      onExclude: (key) => {
        sessions = sessions.map((s) => (s.sessionKey === key ? { ...s, excluded: true } : s));
      },
      onRestore: (key) => {
        sessions = sessions.map((s) => (s.sessionKey === key ? { ...s, excluded: false } : s));
      },
    });

    render(<Memory rows={undefined} />);
    await screen.findByRole('link', { name: 'Drop me' });

    await user.click(screen.getByRole('button', { name: 'Actions for Drop me' }));
    await user.click(screen.getByRole('menuitem', { name: 'Exclude from archive' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Excluded Drop me');
    expect(api.calls.some((c) => c.method === 'DELETE' && c.url === 'apps/memory/sessions/research%3Adrop')).toBe(true);
    expect(screen.queryByRole('link', { name: 'Drop me' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Undo' }));

    expect(api.calls.some((c) => c.method === 'POST' && c.url === 'apps/memory/sessions/research%3Adrop/restore')).toBe(true);
    expect(await screen.findByRole('link', { name: 'Drop me' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('toggles excluded sessions from filter panel and allows restoring an excluded row', async () => {
    const user = userEvent.setup();
    let sessions = [
      makeSession('research:active', { title: 'Active note', excluded: false }),
      makeSession('research:hidden', { title: 'Hidden note', excluded: true }),
    ];

    createMockServer({
      stats: () => makeStats({ excludedSessions: sessions.filter((s) => s.excluded).length }),
      sessions: (params) => {
        const includeExcluded = params.get('includeExcluded') === 'true';
        return includeExcluded ? sessions : sessions.filter((s) => !s.excluded);
      },
      onRestore: (key) => {
        sessions = sessions.map((s) => (s.sessionKey === key ? { ...s, excluded: false } : s));
      },
    });

    render(<Memory rows={undefined} />);
    await screen.findByRole('link', { name: 'Active note' });
    expect(screen.queryByRole('link', { name: 'Hidden note' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Filter memory' }));
    await user.click(screen.getByRole('button', { name: 'Show excluded sessions' }));

    expect(await screen.findByRole('link', { name: 'Hidden note' })).toBeInTheDocument();
    expect(screen.getByText('Excluded')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Actions for Hidden note' }));
    await user.click(screen.getByRole('menuitem', { name: 'Restore to archive' }));

    await vi.waitFor(() => expect(screen.queryByText('Excluded')).toBeNull());
  });

  test('shows 50 of N only when the 50-session cap truncates the active or all-sessions view', async () => {
    const user = userEvent.setup();
    const activeSessions = Array.from({ length: 50 }, (_, i) => makeSession(`s:${i}`, { title: `Session ${i}` }));
    const excludedSessions = Array.from({ length: 5 }, (_, i) => makeSession(`ex:${i}`, { title: `Excluded ${i}`, excluded: true, chunks: 0 }));
    let totalActive = 50;
    createMockServer({
      stats: () => makeStats({ totalSessions: totalActive, excludedSessions: excludedSessions.length }),
      sessions: (params) => {
        const list = params.get('includeExcluded') === 'true' ? [...activeSessions, ...excludedSessions] : activeSessions;
        return list.slice(0, 50);
      },
    });

    const view = render(<Memory rows={undefined} />);
    // 50 active sessions (totalSessions excludes purged excluded sessions) -> active view is complete.
    expect(await screen.findByRole('heading', { name: 'Archived sessions 50' })).toBeInTheDocument();

    // Toggling "Show excluded sessions" includes the 5 excluded rows -> 50 of 55.
    await user.click(screen.getByRole('button', { name: 'Filter memory' }));
    await user.click(screen.getByRole('button', { name: 'Show excluded sessions' }));
    expect(await screen.findByRole('heading', { name: 'Archived sessions 50 of 55' })).toBeInTheDocument();

    // With 55 active + 5 excluded, active view shows 50 of 55 and show-excluded shows 50 of 60.
    totalActive = 55;
    view.unmount();
    render(<Memory rows={undefined} />);
    expect(await screen.findByRole('heading', { name: 'Archived sessions 50 of 55' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Filter memory' }));
    await user.click(screen.getByRole('button', { name: 'Show excluded sessions' }));
    expect(await screen.findByRole('heading', { name: 'Archived sessions 50 of 60' })).toBeInTheDocument();
  });

  test('formats untitled Sleeper session keys and dotted workflow agents into readable labels', async () => {
    createMockServer({
      stats: () => makeStats(),
      sessions: () => [
        makeSession('sleeper:1356407594683482112:16:waivers', {
          title: '',
          agent: 'sleeper.waivers',
          chunks: 1,
          sourceKinds: ['artifact'],
          artifactKinds: ['sleeper.cards'],
        }),
      ],
    });
    render(
      <SessionNamingContext value={{ titleOf: (s) => (s.key.endsWith(':16:waivers') ? 'Week 16 waivers' : s.key), iconOf: () => '' }}>
        <Memory rows={undefined} />
      </SessionNamingContext>,
    );
    expect(await screen.findByRole('link', { name: 'Week 16 waivers' })).toBeInTheDocument();
    expect(screen.getByText(/Sleeper waivers/)).toBeInTheDocument();
  });

  test('highlights regex/HTML tokens safely with <mark>, enforces target size on Show full chunk, and copies chunks with feedback', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const longBody = `Line 1 of chunk.\n${'Verbatim detail sentence. '.repeat(25)}`;
    const longChunks = makeChunkSeries(1, { 0: { heading: 'Long section', text: longBody } });
    const xssHit = makeHit('hit-xss', {
      snippet: 'Avoid <script>alert(1)</script> when matching C++ patterns.',
    });
    createMockServer({
      stats: () => makeStats(),
      sessions: () => [makeSession('research:auth-1', { title: 'Auth architecture' })],
      search: () => [xssHit],
      chunks: (key, params) => serveClampedChunks(key, longChunks, params),
    });

    render(<Memory rows={undefined} />);
    await screen.findByRole('link', { name: 'Auth architecture' });

    const input = screen.getByRole('searchbox', { name: 'Search archive' });
    await user.type(input, '<script> C++');
    await user.click(screen.getByRole('button', { name: 'Search' }));

    const snippetEl = await screen.findByText((_, el) => el?.tagName === 'P' && el.textContent === xssHit.snippet);
    expect(snippetEl.querySelector('script')).toBeNull();
    expect(Array.from(snippetEl.querySelectorAll('mark')).map((m) => m.textContent)).toEqual(['<script>', 'C++']);

    await user.click(screen.getByRole('button', { name: 'Read context' }));
    const expandBtn = await screen.findByRole('button', { name: 'Show full chunk' });
    expect(expandBtn.className).toContain('min-h-7');
    expect(expandBtn.className).toContain('py-1');
    await user.click(expandBtn);
    expect(screen.getByRole('button', { name: 'Show less' })).toBeInTheDocument();

    const copyBtn = screen.getByRole('button', { name: 'Copy chunk #0' });
    expect(copyBtn.className).toContain('min-h-7');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith(longBody);
    await vi.waitFor(() => expect(copyBtn).toHaveTextContent('Copied'));
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(copyBtn).toHaveTextContent('Copy');
  });

  test('supports multi-select source scopes and date presets/custom From-To filters with removable FilterChips', async () => {
    const user = userEvent.setup();
    vi.useFakeTimers({ now: new Date('2026-11-20T12:00:00Z'), toFake: ['Date'] });
    const allSessions = [
      makeSession('s:art', { title: 'Recent report', date: '2026-11-18', sourceKinds: ['artifact'] }),
      makeSession('s:chat', { title: 'Mid month chat', date: '2026-11-10', sourceKinds: ['session'], artifactKinds: [] }),
      makeSession('s:tool', { title: 'Old tool log', date: '2026-09-01', sourceKinds: ['tool_result'], artifactKinds: [] }),
    ];
    const allHits = [
      makeHit('h1', { title: 'Artifact hit', sourceKind: 'artifact', date: '2026-11-18' }),
      makeHit('h2', { title: 'Session hit', sourceKind: 'session', artifactKind: null, date: '2026-11-10' }),
      makeHit('h3', { title: 'Tool hit', sourceKind: 'tool_result', artifactKind: 'bash', date: '2026-11-15' }),
    ];
    const api = createMockServer({
      stats: () => makeStats(),
      sessions: (params) => {
        const kind = params.get('sourceKind');
        return kind ? allSessions.filter((s) => s.sourceKinds.includes(kind as 'artifact' | 'session' | 'tool_result')) : allSessions;
      },
      search: (body) => {
        return allHits.filter((h) => {
          if (body.sourceKind && h.sourceKind !== body.sourceKind) return false;
          if (typeof body.after === 'string' && h.date < body.after) return false;
          if (typeof body.before === 'string' && h.date > body.before) return false;
          return true;
        });
      },
    });

    render(<Memory rows={undefined} />);
    await screen.findByRole('link', { name: 'Recent report' });
    expect(screen.getByRole('link', { name: 'Old tool log' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Filter memory' }));
    const scopeGroup = screen.getByRole('group', { name: 'Archive scope' });
    await user.click(within(scopeGroup).getByRole('button', { name: 'Artifacts' }));
    await user.click(within(scopeGroup).getByRole('button', { name: 'Sessions' }));

    // Multi-select (Artifacts + Sessions) keeps both and excludes tool-only sessions.
    expect(screen.getByRole('link', { name: 'Recent report' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Mid month chat' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Old tool log' })).toBeNull();

    // Date preset "Last 7 days" (since 2026-11-13) narrows archived sessions further.
    const dateGroup = screen.getByRole('group', { name: 'Date range' });
    await user.click(within(dateGroup).getByRole('button', { name: 'Last 7 days' }));
    expect(screen.getByRole('link', { name: 'Recent report' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Mid month chat' })).toBeNull();

    // Run search: multi-select omits single sourceKind and filters client-side, while passing `after`.
    await user.type(screen.getByRole('searchbox', { name: 'Search archive' }), 'token');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('link', { name: 'Artifact hit' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Tool hit' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Session hit' })).toBeNull();

    // Custom From/To date range wires both `after` and `before` to POST /search.
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-11-01' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-11-16' } });
    expect(await screen.findByRole('link', { name: 'Session hit' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Artifact hit' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Tool hit' })).toBeNull();

    const searchBodies = api.calls.filter((c) => c.method === 'POST' && c.url === 'apps/memory/search').map((c) => c.body);
    expect(searchBodies[0]).toEqual({ query: 'token', mode: 'rrf', limit: 25, after: '2026-11-13' });
    expect(searchBodies.at(-1)).toEqual({ query: 'token', mode: 'rrf', limit: 25, after: '2026-11-01', before: '2026-11-16' });

    // Collapse panel and verify removable chips for both scopes and custom date range.
    await user.click(screen.getByRole('button', { name: 'Filter memory (3 active)' }));
    expect(screen.getByRole('button', { name: 'Remove filter: Scope: Artifacts' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove filter: Scope: Sessions' })).toBeInTheDocument();
    const dateChip = screen.getByRole('button', { name: 'Remove filter: Date: 2026-11-01 – 2026-11-16' });
    expect(dateChip).toBeInTheDocument();

    // Removing the date chip clears the date filter and re-runs search without after/before (keeping limit: 25 for multi-scope).
    await user.click(dateChip);
    expect(screen.queryByRole('button', { name: /Remove filter: Date:/ })).toBeNull();
    expect(api.calls.filter((c) => c.method === 'POST' && c.url === 'apps/memory/search').at(-1)?.body).toEqual({
      query: 'token',
      mode: 'rrf',
      limit: 25,
    });
  });

  test('selecting all three source scopes normalizes back to All with a clear helper caption', async () => {
    const user = userEvent.setup();
    createMockServer({
      stats: () => makeStats(),
      sessions: () => [
        makeSession('s:art', { title: 'Report', sourceKinds: ['artifact'] }),
        makeSession('s:chat', { title: 'Chat', sourceKinds: ['session'], artifactKinds: [] }),
        makeSession('s:tool', { title: 'Tool log', sourceKinds: ['tool_result'], artifactKinds: [] }),
      ],
    });

    render(<Memory rows={undefined} />);
    await screen.findByRole('link', { name: 'Report' });

    await user.click(screen.getByRole('button', { name: 'Filter memory' }));
    expect(screen.getByText('All sources included. Pick one or more to narrow.')).toBeInTheDocument();

    const scopeGroup = screen.getByRole('group', { name: 'Archive scope' });
    const allBtn = within(scopeGroup).getByRole('button', { name: 'All' });
    const artifactsBtn = within(scopeGroup).getByRole('button', { name: 'Artifacts' });
    const sessionsBtn = within(scopeGroup).getByRole('button', { name: 'Sessions' });
    const toolsBtn = within(scopeGroup).getByRole('button', { name: 'Tool results' });

    expect(allBtn).toHaveAttribute('aria-pressed', 'true');
    await user.click(artifactsBtn);
    await user.click(sessionsBtn);
    expect(allBtn).toHaveAttribute('aria-pressed', 'false');
    expect(artifactsBtn).toHaveAttribute('aria-pressed', 'true');
    expect(sessionsBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Selecting all 3 resets to All.')).toBeInTheDocument();

    // Picking the 3rd scope cleanly normalizes back to All (no redundant 3-chip active filter state).
    await user.click(toolsBtn);
    expect(allBtn).toHaveAttribute('aria-pressed', 'true');
    expect(artifactsBtn).toHaveAttribute('aria-pressed', 'false');
    expect(sessionsBtn).toHaveAttribute('aria-pressed', 'false');
    expect(toolsBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('link', { name: 'Tool log' })).toBeInTheDocument();
  });
});

describe('memory extension transcript step labels', () => {
  const tool = (name: string, args: unknown = {}) => ({ tool: { name, args } });

  test('returns friendly labels for all four memory tools with and without args', () => {
    expect(stepLabel(tool('list_sessions'))).toBe('Listing archived sessions');
    expect(stepLabel(tool('search_sessions', { query: 'deploy pipeline' }))).toBe(
      'Searching past sessions for "deploy pipeline"',
    );
    expect(stepLabel(tool('search_sessions', {}))).toBe('Searching past sessions');
    expect(stepLabel(tool('search_artifacts', { query: 'auth report' }))).toBe(
      'Searching past artifacts for "auth report"',
    );
    expect(stepLabel(tool('search_artifacts', {}))).toBe('Searching past artifacts');
    expect(stepLabel(tool('read_archive', { session_key: 'research:auth-1' }))).toBe(
      'Reading archived chunks from research:auth-1',
    );
    expect(stepLabel(tool('read_archive', {}))).toBe('Reading archived chunks');
  });
});
