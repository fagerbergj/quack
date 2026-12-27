import { openSqlite } from '@quack/sdk';
import { validate, type Automation } from './automation.ts';

export type AutomationRow = { id: string; source: string; def: string; created: string };
export type SessionLink = { linkKey: string; sessionKey: string; meta?: Record<string, unknown>; updated: string };
export type RoundRow = { triggerId: string; roundKey: string; count: number; updated: string };
export type PendingTrigger = { id: string; triggerId: string; sessionKey: string; payload: Record<string, unknown>; at: string };
export type RunMeta = { sessionKey?: string; title?: string; detail?: string; durationMs?: number };
export type RunRecord = { automationId: string; occurrence: string; status: string; at: string; sessionKey?: string; title?: string; detail?: string; durationMs?: number };
export type RunsCursor = { at: string; automationId: string; occurrence: string };
export type ListRunsQuery = { automationId?: string; status?: string; limit: number; after?: RunsCursor };
export type PauseState = { paused: boolean; pausedAt: string | null; reason: string | null };

export type AutomationsStore = ReturnType<typeof openAutomationsStore>;

export function openAutomationsStore(dbPath: string) {
  // Keep existing table/column names so renaming schedules.db -> automations.db preserves history in place.
  const db = openSqlite(dbPath, `
    CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, source TEXT NOT NULL, def TEXT NOT NULL, created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runs (schedule TEXT NOT NULL, occurrence TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (schedule, occurrence));
    CREATE TABLE IF NOT EXISTS session_links (link_key TEXT PRIMARY KEY, session_key TEXT NOT NULL, meta TEXT, updated TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS trigger_rounds (trigger_id TEXT NOT NULL, round_key TEXT NOT NULL, count INTEGER NOT NULL, updated TEXT NOT NULL, PRIMARY KEY (trigger_id, round_key));
    CREATE TABLE IF NOT EXISTS pending_triggers (id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL, session_key TEXT NOT NULL, payload TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);

  const runCols = new Set((db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>).map((c) => c.name));
  if (!runCols.has('session_key')) db.exec('ALTER TABLE runs ADD COLUMN session_key TEXT');
  if (!runCols.has('title')) db.exec('ALTER TABLE runs ADD COLUMN title TEXT');
  if (!runCols.has('detail')) db.exec('ALTER TABLE runs ADD COLUMN detail TEXT');
  if (!runCols.has('duration_ms')) db.exec('ALTER TABLE runs ADD COLUMN duration_ms INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_at ON runs (at DESC, schedule DESC, occurrence DESC)');

  const upsertStmt = db.prepare(`INSERT INTO schedules (id, source, def, created) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def, source = excluded.source`);
  const recordRunStmt = db.prepare(`INSERT OR IGNORE INTO runs (schedule, occurrence, status, at, session_key, title, detail, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

  function seedConfigJobs(jobs: Record<string, Omit<Automation, 'id'>>, atIso: string) {
    const keep = new Set(Object.keys(jobs));
    for (const [id, raw] of Object.entries(jobs)) {
      const def = validate({ ...raw, id });
      const existing = rowOf(id);
      // Preserve user/API overrides of seeded rules across restarts.
      if (existing && existing.source !== 'config') continue;
      upsertStmt.run(id, 'config', JSON.stringify(def), existing?.created ?? atIso);
    }
    const existing = db.prepare(`SELECT id FROM schedules WHERE source = 'config'`).all() as Array<{ id: string }>;
    const delConfig = db.prepare(`DELETE FROM schedules WHERE id = ? AND source = 'config'`);
    for (const r of existing) {
      if (!keep.has(r.id)) delConfig.run(r.id);
    }
  }

  const rows = () => db.prepare('SELECT * FROM schedules ORDER BY id').all() as AutomationRow[];
  const rowsAfter = (id: string, limit: number) => db.prepare('SELECT * FROM schedules WHERE id > ? ORDER BY id LIMIT ?').all(id, limit) as AutomationRow[];
  const rowOf = (id: string) => db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as AutomationRow | undefined;
  const upsert = (id: string, source: string, def: Automation, created: string) => upsertStmt.run(id, source, JSON.stringify(def), created);
  const remove = (id: string) => Boolean(db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes);

  const runsOf = (id: string, status: string) =>
    (db.prepare('SELECT occurrence FROM runs WHERE schedule = ? AND status = ? ORDER BY at, occurrence').all(id, status) as Array<{ occurrence: string }>).map((r) => r.occurrence);
  const lastFiredAt = (id: string) =>
    (db.prepare(`SELECT at FROM runs WHERE schedule = ? AND status = 'fired' ORDER BY at DESC, occurrence DESC LIMIT 1`).get(id) as { at: string } | undefined)?.at ?? null;
  const lastFiredOccurrence = (id: string) =>
    (db.prepare(`SELECT occurrence FROM runs WHERE schedule = ? AND status = 'fired' ORDER BY at DESC, occurrence DESC LIMIT 1`).get(id) as { occurrence: string } | undefined)?.occurrence ?? null;
  const lastOccurrence = (id: string) => (db.prepare(`SELECT MAX(occurrence) AS o FROM runs WHERE schedule = ?`).get(id) as { o: string | null }).o;
  const hasRun = (id: string, occurrence: string) => Boolean(db.prepare('SELECT 1 FROM runs WHERE schedule = ? AND occurrence = ?').get(id, occurrence));
  const recordRun = (id: string, occurrence: string, status: string, at: string, meta?: RunMeta) =>
    recordRunStmt.run(id, occurrence, status, at, meta?.sessionKey ?? null, meta?.title ?? null, meta?.detail ?? null, meta?.durationMs ?? null);
  const updateRunStatus = (id: string, occurrence: string, status: string, at: string, meta?: RunMeta) =>
    db.prepare(`INSERT INTO runs (schedule, occurrence, status, at, session_key, title, detail, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(schedule, occurrence) DO UPDATE SET
        status = excluded.status,
        at = excluded.at,
        session_key = COALESCE(excluded.session_key, runs.session_key),
        title = COALESCE(excluded.title, runs.title),
        detail = excluded.detail,
        duration_ms = COALESCE(excluded.duration_ms, runs.duration_ms)`)
      .run(id, occurrence, status, at, meta?.sessionKey ?? null, meta?.title ?? null, meta?.detail ?? null, meta?.durationMs ?? null);

  function listRuns(q: ListRunsQuery): RunRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (q.automationId) { where.push('schedule = ?'); params.push(q.automationId); }
    if (q.status) { where.push('status = ?'); params.push(q.status); }
    if (q.after) {
      where.push('(at, schedule, occurrence) < (?, ?, ?)');
      params.push(q.after.at, q.after.automationId, q.after.occurrence);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    params.push(q.limit);
    const raw = db.prepare(`SELECT schedule, occurrence, status, at, session_key, title, detail, duration_ms FROM runs ${clause} ORDER BY at DESC, schedule DESC, occurrence DESC LIMIT ?`).all(...params) as Array<{
      schedule: string; occurrence: string; status: string; at: string; session_key: string | null; title: string | null; detail: string | null; duration_ms: number | null;
    }>;
    return raw.map((r) => ({
      automationId: r.schedule,
      occurrence: r.occurrence,
      status: r.status,
      at: r.at,
      ...(r.session_key && { sessionKey: r.session_key }),
      ...(r.title && { title: r.title }),
      ...(r.detail && { detail: r.detail }),
      ...(r.duration_ms !== null && { durationMs: r.duration_ms }),
    }));
  }

  const getLink = (linkKey: string): SessionLink | undefined => {
    const r = db.prepare('SELECT link_key, session_key, meta, updated FROM session_links WHERE link_key = ?').get(linkKey) as { link_key: string; session_key: string; meta: string | null; updated: string } | undefined;
    return r ? { linkKey: r.link_key, sessionKey: r.session_key, ...(r.meta && { meta: JSON.parse(r.meta) as Record<string, unknown> }), updated: r.updated } : undefined;
  };
  const listLinks = (): SessionLink[] =>
    (db.prepare('SELECT link_key, session_key, meta, updated FROM session_links ORDER BY updated DESC').all() as Array<{ link_key: string; session_key: string; meta: string | null; updated: string }>)
      .map((r) => ({ linkKey: r.link_key, sessionKey: r.session_key, ...(r.meta && { meta: JSON.parse(r.meta) as Record<string, unknown> }), updated: r.updated }));
  const setLink = (linkKey: string, sessionKey: string, updated: string, meta?: Record<string, unknown>) =>
    db.prepare('INSERT INTO session_links (link_key, session_key, meta, updated) VALUES (?, ?, ?, ?) ON CONFLICT(link_key) DO UPDATE SET session_key = excluded.session_key, meta = excluded.meta, updated = excluded.updated')
      .run(linkKey, sessionKey, meta ? JSON.stringify(meta) : null, updated);
  const deleteLink = (linkKey: string) => Boolean(db.prepare('DELETE FROM session_links WHERE link_key = ?').run(linkKey).changes);

  const getRound = (triggerId: string, roundKey: string): number =>
    (db.prepare('SELECT count FROM trigger_rounds WHERE trigger_id = ? AND round_key = ?').get(triggerId, roundKey) as { count: number } | undefined)?.count ?? 0;
  const incrementRound = (triggerId: string, roundKey: string, updated: string): number => {
    const next = getRound(triggerId, roundKey) + 1;
    db.prepare('INSERT INTO trigger_rounds (trigger_id, round_key, count, updated) VALUES (?, ?, ?, ?) ON CONFLICT(trigger_id, round_key) DO UPDATE SET count = excluded.count, updated = excluded.updated')
      .run(triggerId, roundKey, next, updated);
    return next;
  };
  const resetRound = (triggerId: string, roundKey: string) =>
    Boolean(db.prepare('DELETE FROM trigger_rounds WHERE trigger_id = ? AND round_key = ?').run(triggerId, roundKey).changes);
  const listRounds = (triggerId?: string): RoundRow[] => {
    const raw = triggerId
      ? db.prepare('SELECT trigger_id, round_key, count, updated FROM trigger_rounds WHERE trigger_id = ? ORDER BY updated DESC').all(triggerId)
      : db.prepare('SELECT trigger_id, round_key, count, updated FROM trigger_rounds ORDER BY updated DESC').all();
    return (raw as Array<{ trigger_id: string; round_key: string; count: number; updated: string }>).map((r) => ({ triggerId: r.trigger_id, roundKey: r.round_key, count: r.count, updated: r.updated }));
  };

  const enqueuePending = (id: string, triggerId: string, sessionKey: string, payload: Record<string, unknown>, at: string) =>
    db.prepare('INSERT OR IGNORE INTO pending_triggers (id, trigger_id, session_key, payload, at) VALUES (?, ?, ?, ?, ?)').run(id, triggerId, sessionKey, JSON.stringify(payload), at);
  const pendingForSession = (sessionKey?: string): PendingTrigger[] => {
    const raw = sessionKey
      ? db.prepare('SELECT id, trigger_id, session_key, payload, at FROM pending_triggers WHERE session_key = ? ORDER BY at').all(sessionKey)
      : db.prepare('SELECT id, trigger_id, session_key, payload, at FROM pending_triggers ORDER BY at').all();
    return (raw as Array<{ id: string; trigger_id: string; session_key: string; payload: string; at: string }>)
      .map((r) => ({ id: r.id, triggerId: r.trigger_id, sessionKey: r.session_key, payload: JSON.parse(r.payload) as Record<string, unknown>, at: r.at }));
  };
  const deletePending = (id: string) => void db.prepare('DELETE FROM pending_triggers WHERE id = ?').run(id);

  const getMeta = (key: string): string | null =>
    (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  const setMeta = (key: string, value: string) =>
    void db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  const getPauseState = (): PauseState => {
    const raw = getMeta('pause');
    if (!raw) return { paused: false, pausedAt: null, reason: null };
    const parsed = JSON.parse(raw) as Partial<PauseState>;
    return { paused: Boolean(parsed.paused), pausedAt: parsed.pausedAt ?? null, reason: parsed.reason ?? null };
  };
  const setPauseState = (state: PauseState) => setMeta('pause', JSON.stringify(state));
  const getResumedAt = (): string | null => getMeta('resumedAt');
  const setResumedAt = (atIso: string) => setMeta('resumedAt', atIso);

  return {
    seedConfigJobs, rows, rowsAfter, rowOf, upsert, remove,
    runsOf, lastFiredAt, lastFiredOccurrence, lastOccurrence, hasRun, recordRun, updateRunStatus, listRuns,
    getLink, listLinks, setLink, deleteLink,
    getRound, incrementRound, resetRound, listRounds,
    enqueuePending, pendingForSession, deletePending,
    getPauseState, setPauseState, getResumedAt, setResumedAt,
    close: () => db.close(),
  };
}
