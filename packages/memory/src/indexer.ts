import type { MemoryDb } from './db.ts';
import { toEmbeddingBlob, type Embedder } from './embed.ts';
import { extractSession, sessionExclusionReason, type ExportedSession } from './extract.ts';
import type { ResolvedMemorySettings } from './settings.ts';

export type IndexResult =
  | { status: 'indexed'; chunks: number }
  | { status: 'skipped'; reason: string };

export type BackfillStatus = {
  running: boolean;
  scanned: number;
  indexed: number;
  skipped: number;
  errors: number;
  startedAt: number | null;
  finishedAt: number | null;
  lastError: string | null;
};

type SessionListRow = { key: string; agent?: string; state?: string };

export type IndexerConfig = {
  db: MemoryDb;
  embedder: Embedder;
  distributorUrl: string;
  fetch: typeof fetch;
  settings: ResolvedMemorySettings;
  now?: () => number;
};

const EMBED_TEXT_MAX = 2200;
const BACKFILL_PAGE_SIZE = 200;

export type MemoryIndexer = ReturnType<typeof createIndexer>;

/** Indexes finished sessions from distributor exports and runs incremental paginated backfills with bounded concurrency. */
export function createIndexer(config: IndexerConfig) {
  const now = config.now ?? Date.now;
  const concurrency = Math.min(2, Math.max(1, config.settings.maxConcurrency));
  const baseUrl = config.distributorUrl.replace(/\/$/, '');

  let stopped = false;
  const pending = new Set<string>();
  const inFlight = new Set<string>();
  const requeue = new Set<string>();
  const workers = new Set<Promise<void>>();

  let backfillPromise: Promise<BackfillStatus> | undefined;
  let backfillState: BackfillStatus = {
    running: false,
    scanned: 0,
    indexed: 0,
    skipped: 0,
    errors: 0,
    startedAt: null,
    finishedAt: null,
    lastError: null,
  };

  async function indexSession(sessionKey: string): Promise<IndexResult> {
    const existing = config.db.getSession(sessionKey);
    if (existing?.excluded) return { status: 'skipped', reason: 'excluded' };

    const res = await config.fetch(`${baseUrl}/sessions/${encodeURIComponent(sessionKey)}/export`);
    if (res.status === 404) return { status: 'skipped', reason: 'not_found' };
    if (!res.ok) throw new Error(`export ${sessionKey}: HTTP ${res.status}`);

    const exported = (await res.json()) as ExportedSession;
    const extracted = extractSession(exported, config.settings.agents);
    if (!extracted.eligible) return { status: 'skipped', reason: extracted.reason };
    if (existing && existing.contentHash === extracted.contentHash) return { status: 'skipped', reason: 'unchanged' };

    const embedInputs = extracted.chunks.map((c) => `${c.title}\n${c.heading}\n${c.text}`.slice(0, EMBED_TEXT_MAX));
    const vectors = extracted.chunks.length ? await config.embedder(embedInputs) : [];
    const rows = extracted.chunks.map((c, i) => ({ ...c, embedding: toEmbeddingBlob(vectors[i]!) }));

    // Re-check exclusion after async fetch/embed so a concurrent DELETE wins.
    if (config.db.getSession(sessionKey)?.excluded) return { status: 'skipped', reason: 'excluded' };

    config.db.replaceSessionChunks(
      {
        sessionKey: extracted.sessionKey,
        agent: extracted.agent,
        title: extracted.title,
        updatedAt: extracted.updatedAt,
        contentHash: extracted.contentHash,
        indexedAt: now(),
      },
      rows,
    );
    return { status: 'indexed', chunks: rows.length };
  }

  function nextQueued(): string | undefined {
    for (const key of pending) {
      pending.delete(key);
      return key;
    }
    return undefined;
  }

  async function runWorker(): Promise<void> {
    while (!stopped) {
      const key = nextQueued();
      if (!key) return;
      inFlight.add(key);
      try {
        await indexSession(key);
      } catch (err) {
        console.error(`memory: indexing ${key} failed:`, err);
      } finally {
        inFlight.delete(key);
        if (requeue.delete(key) && !stopped) pending.add(key);
      }
    }
  }

  let scheduled = false;
  function scheduleWorkers(): void {
    if (scheduled || stopped) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      while (!stopped && pending.size > 0 && workers.size < concurrency) {
        const task = runWorker().finally(() => {
          workers.delete(task);
          if (!stopped && pending.size > 0) scheduleWorkers();
        });
        workers.add(task);
      }
    });
  }

  function enqueue(sessionKey: string): void {
    if (stopped) return;
    if (inFlight.has(sessionKey)) {
      requeue.add(sessionKey);
      return;
    }
    pending.add(sessionKey);
    scheduleWorkers();
  }

  async function listAllSessions(): Promise<SessionListRow[]> {
    const rows: SessionListRow[] = [];
    for (let token = ''; !stopped;) {
      const qs = new URLSearchParams({ pageSize: String(BACKFILL_PAGE_SIZE), ...(token && { pageToken: token }) });
      const res = await config.fetch(`${baseUrl}/sessions?${qs}`);
      if (!res.ok) throw new Error(`list sessions: HTTP ${res.status}`);
      const page = (await res.json()) as { sessions?: SessionListRow[]; nextPageToken?: string };
      rows.push(...(page.sessions ?? []));
      if (!page.nextPageToken) break;
      token = page.nextPageToken;
    }
    return rows;
  }

  async function processBackfillRow(row: SessionListRow): Promise<void> {
    backfillState.scanned++;
    if (sessionExclusionReason(row, config.settings.agents) || config.db.getSession(row.key)?.excluded) {
      backfillState.skipped++;
      return;
    }
    try {
      const res = await indexSession(row.key);
      if (res.status === 'indexed') backfillState.indexed++;
      else backfillState.skipped++;
    } catch (err) {
      backfillState.errors++;
      backfillState.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  async function executeBackfill(): Promise<BackfillStatus> {
    backfillState = { running: true, scanned: 0, indexed: 0, skipped: 0, errors: 0, startedAt: now(), finishedAt: null, lastError: null };
    try {
      const rows = await listAllSessions();
      let cursor = 0;
      const runPool = async () => {
        while (!stopped && cursor < rows.length) {
          const row = rows[cursor++]!;
          await processBackfillRow(row);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, rows.length)) }, () => runPool()));
    } catch (err) {
      backfillState.errors++;
      backfillState.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      backfillState.running = false;
      backfillState.finishedAt = now();
      backfillPromise = undefined;
    }
    return { ...backfillState };
  }

  function runBackfill(): Promise<BackfillStatus> {
    if (backfillPromise) return backfillPromise;
    backfillPromise = executeBackfill();
    return backfillPromise;
  }

  function triggerBackfill(): BackfillStatus {
    if (!backfillPromise && !stopped) void runBackfill();
    return { ...backfillState };
  }

  async function drain(): Promise<void> {
    while (scheduled || workers.size > 0 || pending.size > 0) {
      if (scheduled) await Promise.resolve();
      if (workers.size > 0) await Promise.all(workers);
    }
    if (backfillPromise) await backfillPromise;
  }

  async function stop(): Promise<void> {
    stopped = true;
    pending.clear();
    requeue.clear();
    await Promise.all(workers);
    if (backfillPromise) await backfillPromise;
  }

  return {
    indexSession,
    enqueue,
    runBackfill,
    triggerBackfill,
    backfillStatus: (): BackfillStatus => ({ ...backfillState }),
    drain,
    stop,
  };
}
