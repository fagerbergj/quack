import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type SourceKind = 'session' | 'artifact';

export type IndexedSessionRow = {
  sessionKey: string;
  agent: string;
  title: string;
  updatedAt: number;
  contentHash: string;
  excluded: boolean;
  indexedAt: number;
};

export type ChunkInput = {
  id: string;
  sessionKey: string;
  chunkIdx: number;
  sourceKind: SourceKind;
  artifactKind: string | null;
  title: string;
  heading: string;
  date: string;
  text: string;
  urls: string[];
  embedding: Uint8Array;
};

export type StoredChunk = Omit<ChunkInput, 'embedding'> & { embedding: Uint8Array };

export type SessionListItem = {
  sessionKey: string;
  agent: string;
  title: string;
  updatedAt: number;
  date: string;
  chunks: number;
  sourceKinds: SourceKind[];
  artifactKinds: string[];
  excluded: boolean;
};

export type ArchiveStats = {
  totalChunks: number;
  totalSessions: number;
  sessionChunks: number;
  artifactChunks: number;
  artifactsByKind: Record<string, number>;
  excludedSessions: number;
  dbBytes: number;
};

export type ChunkFilter = { sourceKind?: SourceKind; artifactKind?: string };

type RawChunkRow = {
  id: string;
  session_key: string;
  chunk_idx: number;
  source_kind: SourceKind;
  artifact_kind: string | null;
  title: string;
  heading: string;
  date: string;
  text: string;
  urls: string;
  embedding: Uint8Array;
};

type RawSessionRow = {
  session_key: string;
  agent: string;
  title: string;
  updated_at: number;
  content_hash: string;
  excluded: number;
  indexed_at: number;
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS indexed_sessions (
    session_key TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    title TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    excluded INTEGER NOT NULL DEFAULT 0,
    indexed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chunks (
    id TEXT PRIMARY KEY,
    session_key TEXT NOT NULL,
    chunk_idx INTEGER NOT NULL,
    source_kind TEXT NOT NULL,
    artifact_kind TEXT,
    title TEXT NOT NULL,
    heading TEXT NOT NULL,
    date TEXT NOT NULL,
    text TEXT NOT NULL,
    urls TEXT NOT NULL,
    embedding BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chunks_session ON chunks(session_key, chunk_idx);
  CREATE INDEX IF NOT EXISTS idx_chunks_kind ON chunks(source_kind, artifact_kind);
  CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    id UNINDEXED,
    title,
    heading,
    text,
    tokenize = 'unicode61 tokenchars '''''
  );
`;

const toChunk = (r: RawChunkRow): StoredChunk => ({
  id: r.id,
  sessionKey: r.session_key,
  chunkIdx: r.chunk_idx,
  sourceKind: r.source_kind,
  artifactKind: r.artifact_kind,
  title: r.title,
  heading: r.heading,
  date: r.date,
  text: r.text,
  urls: JSON.parse(r.urls) as string[],
  embedding: r.embedding,
});

const toSession = (r: RawSessionRow): IndexedSessionRow => ({
  sessionKey: r.session_key,
  agent: r.agent,
  title: r.title,
  updatedAt: r.updated_at,
  contentHash: r.content_hash,
  excluded: r.excluded === 1,
  indexedAt: r.indexed_at,
});

const splitCsv = (raw: string | null): string[] => (raw ? raw.split(',').filter(Boolean) : []);

function filterWhere(filter: ChunkFilter, prefix = ''): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.sourceKind) {
    clauses.push(`${prefix}source_kind = ?`);
    params.push(filter.sourceKind);
  }
  if (filter.artifactKind) {
    clauses.push(`${prefix}artifact_kind = ?`);
    params.push(filter.artifactKind);
  }
  return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
}

function dbFileBytes(dbPath: string): number {
  if (dbPath === ':memory:') return 0;
  try {
    return statSync(dbPath).size;
  } catch {
    return 0;
  }
}

type RawListRow = {
  session_key: string; agent: string; title: string; updated_at: number; excluded: number;
  chunk_count: number; latest_date: string | null; source_kinds: string | null; artifact_kinds: string | null;
};

function toSessionListItem(
  r: RawListRow,
  opts: { needle: string; sourceKind?: SourceKind; includeExcluded?: boolean },
): SessionListItem | undefined {
  const excluded = r.excluded === 1;
  if (excluded ? !opts.includeExcluded : r.chunk_count === 0) return undefined;
  const sourceKinds = splitCsv(r.source_kinds) as SourceKind[];
  if (opts.sourceKind && !sourceKinds.includes(opts.sourceKind)) return undefined;
  const artifactKinds = splitCsv(r.artifact_kinds);
  const date = r.latest_date ?? (r.updated_at > 0 ? new Date(r.updated_at).toISOString().slice(0, 10) : '');
  const haystack = `${r.session_key} ${r.title} ${r.agent} ${sourceKinds.join(' ')} ${artifactKinds.join(' ')} ${date}`.toLowerCase();
  if (opts.needle && !haystack.includes(opts.needle)) return undefined;
  return { sessionKey: r.session_key, agent: r.agent, title: r.title, updatedAt: r.updated_at, date, chunks: r.chunk_count, sourceKinds, artifactKinds, excluded };
}

export type MemoryDb = ReturnType<typeof openMemoryDb>;

/** Opens the deterministic search index on disk or `:memory:` and ensures its schema exists. */
export function openMemoryDb(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);

  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const purgeChunks = (sessionKey: string) => {
    db.prepare('DELETE FROM chunks_fts WHERE id IN (SELECT id FROM chunks WHERE session_key = ?)').run(sessionKey);
    db.prepare('DELETE FROM chunks WHERE session_key = ?').run(sessionKey);
  };

  const getSession = (sessionKey: string): IndexedSessionRow | undefined => {
    const row = db.prepare('SELECT * FROM indexed_sessions WHERE session_key = ?').get(sessionKey) as RawSessionRow | undefined;
    return row ? toSession(row) : undefined;
  };

  const replaceSessionChunks = (
    session: Omit<IndexedSessionRow, 'excluded'>,
    chunks: readonly ChunkInput[],
  ): void => {
    const upsertSession = db.prepare(`
      INSERT INTO indexed_sessions (session_key, agent, title, updated_at, content_hash, excluded, indexed_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        agent = excluded.agent,
        title = excluded.title,
        updated_at = excluded.updated_at,
        content_hash = excluded.content_hash,
        excluded = 0,
        indexed_at = excluded.indexed_at
    `);
    const insChunk = db.prepare(`
      INSERT INTO chunks (id, session_key, chunk_idx, source_kind, artifact_kind, title, heading, date, text, urls, embedding)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insFts = db.prepare('INSERT INTO chunks_fts (id, title, heading, text) VALUES (?, ?, ?, ?)');
    tx(() => {
      purgeChunks(session.sessionKey);
      upsertSession.run(session.sessionKey, session.agent, session.title, session.updatedAt, session.contentHash, session.indexedAt);
      for (const c of chunks) {
        insChunk.run(c.id, c.sessionKey, c.chunkIdx, c.sourceKind, c.artifactKind, c.title, c.heading, c.date, c.text, JSON.stringify(c.urls), c.embedding);
        insFts.run(c.id, c.title, c.heading, c.text);
      }
    });
  };

  const excludeSession = (sessionKey: string, excluded: boolean, nowMs: number): void => {
    tx(() => {
      if (excluded) {
        purgeChunks(sessionKey);
        db.prepare(`
          INSERT INTO indexed_sessions (session_key, agent, title, updated_at, content_hash, excluded, indexed_at)
          VALUES (?, '', '', 0, '', 1, ?)
          ON CONFLICT(session_key) DO UPDATE SET excluded = 1, content_hash = '', indexed_at = excluded.indexed_at
        `).run(sessionKey, nowMs);
      } else {
        db.prepare(`UPDATE indexed_sessions SET excluded = 0, content_hash = '', indexed_at = ? WHERE session_key = ?`).run(nowMs, sessionKey);
      }
    });
  };

  const listSessions = (opts: { filter?: string; sourceKind?: SourceKind; limit?: number; includeExcluded?: boolean } = {}): SessionListItem[] => {
    const rows = db.prepare(`
      SELECT
        s.session_key, s.agent, s.title, s.updated_at, s.excluded,
        COUNT(c.id) AS chunk_count,
        MAX(c.date) AS latest_date,
        GROUP_CONCAT(DISTINCT c.source_kind) AS source_kinds,
        GROUP_CONCAT(DISTINCT c.artifact_kind) AS artifact_kinds
      FROM indexed_sessions s
      LEFT JOIN chunks c ON c.session_key = s.session_key
      GROUP BY s.session_key
      ORDER BY s.updated_at DESC, s.session_key ASC
    `).all() as RawListRow[];

    const needle = opts.filter?.trim().toLowerCase() ?? '';
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
    const items: SessionListItem[] = [];
    for (const r of rows) {
      const item = toSessionListItem(r, { needle, sourceKind: opts.sourceKind, includeExcluded: opts.includeExcluded });
      if (item) items.push(item);
      if (items.length >= limit) break;
    }
    return items;
  };

  const readChunks = (sessionKey: string, startIdx: number, endIdx: number): { total: number; chunks: StoredChunk[] } => {
    const countRow = db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE session_key = ?').get(sessionKey) as { n: number };
    const rows = db.prepare('SELECT * FROM chunks WHERE session_key = ? AND chunk_idx >= ? AND chunk_idx <= ? ORDER BY chunk_idx ASC').all(sessionKey, startIdx, endIdx) as RawChunkRow[];
    return { total: countRow.n, chunks: rows.map(toChunk) };
  };

  const searchFts = (ftsQuery: string, filter: ChunkFilter, limit: number): Array<{ chunk: StoredChunk; bm25: number }> => {
    const { sql, params } = filterWhere(filter, 'c.');
    const rows = db.prepare(`
      SELECT c.*, bm25(chunks_fts, 2.0, 1.5, 1.0) AS score
      FROM chunks_fts
      JOIN chunks c ON c.id = chunks_fts.id
      WHERE chunks_fts MATCH ?${sql}
      ORDER BY score ASC
      LIMIT ?
    `).all(ftsQuery, ...params, limit) as Array<RawChunkRow & { score: number }>;
    return rows.map((r) => ({ chunk: toChunk(r), bm25: -r.score }));
  };

  const listChunks = (filter: ChunkFilter = {}): StoredChunk[] => {
    const { sql, params } = filterWhere(filter);
    const rows = db.prepare(`SELECT * FROM chunks WHERE 1 = 1${sql}`).all(...params) as RawChunkRow[];
    return rows.map(toChunk);
  };

  const stats = (): ArchiveStats => {
    const counts = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN source_kind = 'session' THEN 1 ELSE 0 END) AS sessions,
        SUM(CASE WHEN source_kind = 'artifact' THEN 1 ELSE 0 END) AS artifacts,
        COUNT(DISTINCT session_key) AS session_count
      FROM chunks
    `).get() as { total: number; sessions: number | null; artifacts: number | null; session_count: number };
    const byKindRows = db.prepare(`
      SELECT artifact_kind, COUNT(*) AS n FROM chunks
      WHERE source_kind = 'artifact' AND artifact_kind IS NOT NULL
      GROUP BY artifact_kind
    `).all() as Array<{ artifact_kind: string; n: number }>;
    const excluded = db.prepare('SELECT COUNT(*) AS n FROM indexed_sessions WHERE excluded = 1').get() as { n: number };
    return {
      totalChunks: counts.total,
      totalSessions: counts.session_count,
      sessionChunks: counts.sessions ?? 0,
      artifactChunks: counts.artifacts ?? 0,
      artifactsByKind: Object.fromEntries(byKindRows.map((r) => [r.artifact_kind, r.n])),
      excludedSessions: excluded.n,
      dbBytes: dbFileBytes(dbPath),
    };
  };

  return {
    getSession,
    replaceSessionChunks,
    excludeSession,
    listSessions,
    readChunks,
    searchFts,
    listChunks,
    stats,
    close: () => db.close(),
  };
}
