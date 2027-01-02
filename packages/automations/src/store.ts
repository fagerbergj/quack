import { ensureColumns, openSqlite, prepareCache } from '@quack/sdk';
import { validate, type Automation } from './automation.ts';

export const PENDING_TTL_MS = 6 * 3_600_000;

export type AutomationRow = { id: string; source: string; def: string; created: string };
export type SessionLink = { linkKey: string; sessionKey: string; meta?: Record<string, unknown>; updated: string };
export type RoundRow = { triggerId: string; roundKey: string; count: number; updated: string };
export type PendingTrigger = { id: string; triggerId: string; sessionKey: string; payload: Record<string, unknown>; at: string };
export type RunMeta = { sessionKey?: string; title?: string; detail?: string; durationMs?: number };
export type RunRecord = RunMeta & { automationId: string; occurrence: string; status: string; at: string };
export type RunsCursor = { at: string; automationId: string; occurrence: string };
export type ListRunsQuery = { automationId?: string; status?: string; limit: number; after?: RunsCursor };
export type PauseState = { paused: boolean; pausedAt: string | null; reason: string | null };
export type AutomationsStore = ReturnType<typeof openAutomationsStore>;

type RawLink = { link_key: string; session_key: string; meta: string | null; updated: string };
const mapLink = (r: RawLink): SessionLink => ({
  linkKey: r.link_key, sessionKey: r.session_key,
  ...(r.meta && { meta: JSON.parse(r.meta) as Record<string, unknown> }), updated: r.updated,
});
type RawPending = { id: string; trigger_id: string; session_key: string; payload: string; at: string };
const mapPending = (r: RawPending): PendingTrigger => ({
  id: r.id, triggerId: r.trigger_id, sessionKey: r.session_key,
  payload: JSON.parse(r.payload) as Record<string, unknown>, at: r.at,
});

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
  ensureColumns(db, 'runs', [['session_key', 'TEXT'], ['title', 'TEXT'], ['detail', 'TEXT'], ['duration_ms', 'INTEGER']]);
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_at ON runs (at DESC, schedule DESC, occurrence DESC)');
  const q = prepareCache(db);

  const upsert = (id: string, source: string, def: Automation, created: string) =>
    q('INSERT INTO schedules (id, source, def, created) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def, source = excluded.source').run(id, source, JSON.stringify(def), created);
  const rowOf = (id: string) => q('SELECT * FROM schedules WHERE id = ?').get(id) as AutomationRow | undefined;

  function seedConfigJobs(jobs: Record<string, Omit<Automation, 'id'>>, atIso: string) {
    const keep = new Set(Object.keys(jobs));
    for (const [id, raw] of Object.entries(jobs)) {
      const def = validate({ ...raw, id });
      const existing = rowOf(id);
      // Preserve user/API overrides of seeded rules across restarts.
      if (existing && existing.source !== 'config') continue;
      upsert(id, 'config', def, existing?.created ?? atIso);
    }
    const delConfig = q(`DELETE FROM schedules WHERE id = ? AND source = 'config'`);
    for (const r of q(`SELECT id FROM schedules WHERE source = 'config'`).all() as Array<{ id: string }>) {
      if (!keep.has(r.id)) delConfig.run(r.id);
    }
  }

  const runParams = (id: string, occurrence: string, status: string, at: string, m?: RunMeta) =>
    [id, occurrence, status, at, m?.sessionKey ?? null, m?.title ?? null, m?.detail ?? null, m?.durationMs ?? null] as const;

  function listRuns(query: ListRunsQuery): RunRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.automationId) { where.push('schedule = ?'); params.push(query.automationId); }
    if (query.status) { where.push('status = ?'); params.push(query.status); }
    if (query.after) { where.push('(at, schedule, occurrence) < (?, ?, ?)'); params.push(query.after.at, query.after.automationId, query.after.occurrence); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const raw = q(`SELECT schedule, occurrence, status, at, session_key, title, detail, duration_ms FROM runs ${clause} ORDER BY at DESC, schedule DESC, occurrence DESC LIMIT ?`).all(...params, query.limit) as Array<{
      schedule: string; occurrence: string; status: string; at: string; session_key: string | null; title: string | null; detail: string | null; duration_ms: number | null;
    }>;
    return raw.map((r) => ({
      automationId: r.schedule, occurrence: r.occurrence, status: r.status, at: r.at,
      ...(r.session_key && { sessionKey: r.session_key }), ...(r.title && { title: r.title }),
      ...(r.detail && { detail: r.detail }), ...(r.duration_ms !== null && { durationMs: r.duration_ms }),
    }));
  }

  const getRound = (triggerId: string, roundKey: string): number =>
    (q('SELECT count FROM trigger_rounds WHERE trigger_id = ? AND round_key = ?').get(triggerId, roundKey) as { count: number } | undefined)?.count ?? 0;
  const getMeta = (key: string): string | null =>
    (q('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  const setMeta = (key: string, value: string) =>
    void q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

  return {
    seedConfigJobs,
    rows: () => q('SELECT * FROM schedules ORDER BY id').all() as AutomationRow[],
    rowsAfter: (id: string, limit: number) => q('SELECT * FROM schedules WHERE id > ? ORDER BY id LIMIT ?').all(id, limit) as AutomationRow[],
    rowOf, upsert,
    remove: (id: string) => Boolean(q('DELETE FROM schedules WHERE id = ?').run(id).changes),
    runsOf: (id: string, status: string) =>
      (q('SELECT occurrence FROM runs WHERE schedule = ? AND status = ? ORDER BY at, occurrence').all(id, status) as Array<{ occurrence: string }>).map((r) => r.occurrence),
    lastFiredAt: (id: string) =>
      (q(`SELECT at FROM runs WHERE schedule = ? AND status = 'fired' ORDER BY at DESC, occurrence DESC LIMIT 1`).get(id) as { at: string } | undefined)?.at ?? null,
    lastFiredOccurrence: (id: string) => {
      const row = q(`SELECT occurrence, at FROM runs WHERE schedule = ? AND status = 'fired' ORDER BY at DESC, occurrence DESC LIMIT 1`).get(id) as { occurrence: string; at: string } | undefined;
      return !row ? null : row.occurrence.startsWith('manual:') ? row.at : row.occurrence;
    },
    lastOccurrence: (id: string) =>
      (q(`SELECT MAX(occurrence) AS o FROM runs WHERE schedule = ? AND occurrence NOT LIKE 'manual:%'`).get(id) as { o: string | null }).o,
    hasRun: (id: string, occurrence: string) => Boolean(q('SELECT 1 FROM runs WHERE schedule = ? AND occurrence = ?').get(id, occurrence)),
    recordRun: (id: string, occurrence: string, status: string, at: string, meta?: RunMeta) =>
      q('INSERT OR IGNORE INTO runs (schedule, occurrence, status, at, session_key, title, detail, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(...runParams(id, occurrence, status, at, meta)),
    updateRunStatus: (id: string, occurrence: string, status: string, at: string, meta?: RunMeta) =>
      q(`INSERT INTO runs (schedule, occurrence, status, at, session_key, title, detail, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(schedule, occurrence) DO UPDATE SET status = excluded.status, at = excluded.at,
          session_key = COALESCE(excluded.session_key, runs.session_key), title = COALESCE(excluded.title, runs.title),
          detail = excluded.detail, duration_ms = COALESCE(excluded.duration_ms, runs.duration_ms)`).run(...runParams(id, occurrence, status, at, meta)),
    listRuns,
    getLink: (linkKey: string): SessionLink | undefined => {
      const r = q('SELECT link_key, session_key, meta, updated FROM session_links WHERE link_key = ?').get(linkKey) as RawLink | undefined;
      return r ? mapLink(r) : undefined;
    },
    listLinks: (): SessionLink[] => (q('SELECT link_key, session_key, meta, updated FROM session_links ORDER BY updated DESC').all() as RawLink[]).map(mapLink),
    setLink: (linkKey: string, sessionKey: string, updated: string, meta?: Record<string, unknown>) =>
      q('INSERT INTO session_links (link_key, session_key, meta, updated) VALUES (?, ?, ?, ?) ON CONFLICT(link_key) DO UPDATE SET session_key = excluded.session_key, meta = excluded.meta, updated = excluded.updated')
        .run(linkKey, sessionKey, meta ? JSON.stringify(meta) : null, updated),
    deleteLink: (linkKey: string) => Boolean(q('DELETE FROM session_links WHERE link_key = ?').run(linkKey).changes),
    getRound,
    incrementRound: (triggerId: string, roundKey: string, updated: string): number => {
      const next = getRound(triggerId, roundKey) + 1;
      q('INSERT INTO trigger_rounds (trigger_id, round_key, count, updated) VALUES (?, ?, ?, ?) ON CONFLICT(trigger_id, round_key) DO UPDATE SET count = excluded.count, updated = excluded.updated')
        .run(triggerId, roundKey, next, updated);
      return next;
    },
    resetRound: (triggerId: string, roundKey: string) =>
      Boolean(q('DELETE FROM trigger_rounds WHERE trigger_id = ? AND round_key = ?').run(triggerId, roundKey).changes),
    listRounds: (triggerId?: string): RoundRow[] => {
      const sql = `SELECT trigger_id, round_key, count, updated FROM trigger_rounds ${triggerId ? 'WHERE trigger_id = ? ' : ''}ORDER BY updated DESC`;
      const raw = (triggerId ? q(sql).all(triggerId) : q(sql).all()) as Array<{ trigger_id: string; round_key: string; count: number; updated: string }>;
      return raw.map((r) => ({ triggerId: r.trigger_id, roundKey: r.round_key, count: r.count, updated: r.updated }));
    },
    enqueuePending: (id: string, triggerId: string, sessionKey: string, payload: Record<string, unknown>, at: string, replace = false) =>
      q(`INSERT OR ${replace ? 'REPLACE' : 'IGNORE'} INTO pending_triggers (id, trigger_id, session_key, payload, at) VALUES (?, ?, ?, ?, ?)`).run(id, triggerId, sessionKey, JSON.stringify(payload), at),
    getPending: (id: string): PendingTrigger | undefined => {
      const r = q('SELECT id, trigger_id, session_key, payload, at FROM pending_triggers WHERE id = ?').get(id) as RawPending | undefined;
      return r ? mapPending(r) : undefined;
    },
    countPending: (): number => (q('SELECT COUNT(*) AS n FROM pending_triggers').get() as { n: number }).n,
    pendingForSession: (sessionKey?: string): PendingTrigger[] => {
      const sql = `SELECT id, trigger_id, session_key, payload, at FROM pending_triggers ${sessionKey ? 'WHERE session_key = ? ' : ''}ORDER BY at`;
      const raw = (sessionKey ? q(sql).all(sessionKey) : q(sql).all()) as RawPending[];
      return raw.map(mapPending);
    },
    deletePending: (id: string) => Boolean(q('DELETE FROM pending_triggers WHERE id = ?').run(id).changes),
    getPauseState: (): PauseState => {
      const raw = getMeta('pause');
      if (!raw) return { paused: false, pausedAt: null, reason: null };
      const parsed = JSON.parse(raw) as Partial<PauseState>;
      return { paused: Boolean(parsed.paused), pausedAt: parsed.pausedAt ?? null, reason: parsed.reason ?? null };
    },
    setPauseState: (state: PauseState) => setMeta('pause', JSON.stringify(state)),
    getResumedAt: () => getMeta('resumedAt'),
    setResumedAt: (atIso: string) => setMeta('resumedAt', atIso),
    getAiTriage: (): boolean | undefined => {
      const raw = getMeta('aiTriage');
      return raw === null ? undefined : raw === 'true';
    },
    setAiTriage: (enabled: boolean) => setMeta('aiTriage', enabled ? 'true' : 'false'),
    close: () => db.close(),
  };
}
