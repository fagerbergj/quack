import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openSqlite } from '@quack/sdk';
import { classifyAudience, OPERATOR_CATEGORIES } from './classify.ts';
import type { DiagnosticCategory, DiagnosticSeverity, DoctorIncident, DoctorOccurrence, IncidentAudience, IncidentStatus, SessionScanInput } from './types.ts';

const OP_CAT_SQL = OPERATOR_CATEGORIES.map((c) => `'${c}'`).join(', ');
const SEVERITY_RANK_SQL = "CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END";
const severityRank = (s: DiagnosticSeverity): number => (s === 'critical' ? 0 : s === 'warn' ? 1 : 2);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS scanned_sessions (
  session_key TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  outcome TEXT NOT NULL,
  silent_success INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  scanned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS incidents (
  fingerprint TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  tool TEXT NOT NULL,
  title TEXT NOT NULL,
  sample_excerpt TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  session_count INTEGER NOT NULL DEFAULT 1,
  silent_success_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  ack_note TEXT,
  acked_at INTEGER,
  fix_session_key TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL,
  session_key TEXT NOT NULL,
  tool TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  excerpt_hash TEXT NOT NULL,
  outcome TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  UNIQUE(fingerprint, session_key, excerpt_hash)
);
CREATE INDEX IF NOT EXISTS idx_incidents_status_seen ON incidents(status, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_seen_fp ON incidents(last_seen DESC, fingerprint ASC);
CREATE INDEX IF NOT EXISTS idx_occurrences_fp_seen ON occurrences(fingerprint, seen_at DESC);
`;

type DbRow = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' ? v : Number(v ?? 0));

const toIncident = (r: DbRow): DoctorIncident => {
  const category = str(r.category) as DiagnosticCategory;
  return {
    fingerprint: str(r.fingerprint),
    category,
    audience: classifyAudience(category),
    severity: str(r.severity) as DiagnosticSeverity,
    tool: str(r.tool),
    title: str(r.title),
    sampleExcerpt: str(r.sample_excerpt),
    firstSeen: num(r.first_seen),
    lastSeen: num(r.last_seen),
    count: num(r.count),
    sessionCount: num(r.session_count),
    silentSuccessCount: num(r.silent_success_count),
    status: str(r.status) as IncidentStatus,
    ackNote: typeof r.ack_note === 'string' ? r.ack_note : null,
    ackedAt: typeof r.acked_at === 'number' ? r.acked_at : null,
    fixSessionKey: typeof r.fix_session_key === 'string' ? r.fix_session_key : null,
  };
};

const toOccurrence = (r: DbRow): DoctorOccurrence => ({
  fingerprint: str(r.fingerprint),
  sessionKey: str(r.session_key),
  tool: str(r.tool),
  excerpt: str(r.excerpt),
  outcome: str(r.outcome),
  seenAt: num(r.seen_at),
});

export type IncidentCursor = { severityRank: number; lastSeen: number; fingerprint: string };

export type IncidentFilter = {
  status?: IncidentStatus;
  severity?: DiagnosticSeverity;
  category?: DiagnosticCategory;
  audience?: IncidentAudience;
  since?: number;
  limit?: number;
  after?: IncidentCursor;
};

export type DoctorDb = ReturnType<typeof openDoctorDb>;

function refreshIncidentCounts(db: DatabaseSync, fp: string, nowMs: number) {
  const stats = db.prepare(`
    SELECT count(*) AS cnt, count(DISTINCT session_key) AS scnt,
           min(seen_at) AS first_s, max(seen_at) AS last_s
    FROM occurrences WHERE fingerprint = ?
  `).get(fp) as DbRow;
  if (num(stats.cnt) === 0) {
    db.prepare('DELETE FROM incidents WHERE fingerprint = ?').run(fp);
    return;
  }
  const silentSessions = db.prepare(`
    SELECT count(DISTINCT session_key) AS c FROM occurrences WHERE fingerprint = ? AND outcome = 'succeeded'
  `).get(fp) as DbRow;
  db.prepare(`
    UPDATE incidents SET count = ?, session_count = ?, silent_success_count = ?, first_seen = ?, last_seen = ?, updated_at = ?
    WHERE fingerprint = ?
  `).run(num(stats.cnt), num(stats.scnt), num(silentSessions.c), num(stats.first_s), num(stats.last_s), nowMs, fp);
}

function pruneStaleOccurrences(db: DatabaseSync, sessionKey: string, events: SessionScanInput['events'], touched: Set<string>) {
  const prevRows = db.prepare('SELECT id, fingerprint, excerpt_hash FROM occurrences WHERE session_key = ?').all(sessionKey) as DbRow[];
  const nextKeys = new Set(events.map((ev) => `${ev.fingerprint}\0${createHash('sha256').update(ev.excerpt).digest('hex').slice(0, 12)}`));
  for (const row of prevRows) {
    const fp = str(row.fingerprint);
    if (!nextKeys.has(`${fp}\0${str(row.excerpt_hash)}`)) {
      db.prepare('DELETE FROM occurrences WHERE id = ?').run(num(row.id));
      touched.add(fp);
    }
  }
}

/** Opens the SQLite incident store for the doctor extension. */
export function openDoctorDb(dbPath: string) {
  const db = openSqlite(dbPath, SCHEMA);
  const incCols = new Set((db.prepare('PRAGMA table_info(incidents)').all() as DbRow[]).map((c) => str(c.name)));
  if (!incCols.has('fix_session_key')) db.exec('ALTER TABLE incidents ADD COLUMN fix_session_key TEXT');

  function getScanned(sessionKey: string): { contentHash: string; scannedAt: number } | undefined {
    const r = db.prepare('SELECT content_hash, scanned_at FROM scanned_sessions WHERE session_key = ?').get(sessionKey) as DbRow | undefined;
    return r ? { contentHash: str(r.content_hash), scannedAt: num(r.scanned_at) } : undefined;
  }

  function recordSessionScan(scan: SessionScanInput): { skipped: boolean; newCritical: string[] } {
    const prev = getScanned(scan.sessionKey);
    if (prev && prev.contentHash === scan.contentHash) return { skipped: true, newCritical: [] };

    const newCritical: string[] = [];
    const touched = new Set<string>();
    db.exec('BEGIN');
    try {
      db.prepare(`
        INSERT INTO scanned_sessions (session_key, content_hash, outcome, silent_success, error_count, scanned_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          content_hash = excluded.content_hash, outcome = excluded.outcome,
          silent_success = excluded.silent_success, error_count = excluded.error_count, scanned_at = excluded.scanned_at
      `).run(scan.sessionKey, scan.contentHash, scan.outcome, scan.silentSuccess ? 1 : 0, scan.events.length, scan.scannedAt);

      pruneStaleOccurrences(db, scan.sessionKey, scan.events, touched);

      for (const ev of scan.events) {
        const exHash = createHash('sha256').update(ev.excerpt).digest('hex').slice(0, 12);
        const existing = db.prepare('SELECT status, acked_at, severity FROM incidents WHERE fingerprint = ?').get(ev.fingerprint) as DbRow | undefined;
        const inserted = db.prepare(`
          INSERT OR IGNORE INTO occurrences (fingerprint, session_key, tool, excerpt, excerpt_hash, outcome, seen_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(ev.fingerprint, scan.sessionKey, ev.tool, ev.excerpt, exHash, scan.outcome, ev.seenAt);

        if (!existing) {
          db.prepare(`
            INSERT INTO incidents (fingerprint, category, severity, tool, title, sample_excerpt, first_seen, last_seen, count, session_count, silent_success_count, status, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 'open', ?)
          `).run(ev.fingerprint, ev.category, ev.severity, ev.tool, ev.title, ev.excerpt, ev.seenAt, ev.seenAt, scan.silentSuccess ? 1 : 0, scan.scannedAt);
          if (ev.severity === 'critical') newCritical.push(ev.fingerprint);
        } else if (inserted.changes > 0 && str(existing.status) !== 'open' && ev.seenAt > num(existing.acked_at)) {
          // A previously acknowledged or resolved incident recurred on newer activity: reopen it.
          db.prepare("UPDATE incidents SET status = 'open', ack_note = NULL, acked_at = NULL, fix_session_key = NULL, updated_at = ? WHERE fingerprint = ?")
            .run(scan.scannedAt, ev.fingerprint);
          if (ev.severity === 'critical' || str(existing.severity) === 'critical') newCritical.push(ev.fingerprint);
        }
        touched.add(ev.fingerprint);
      }
      for (const fp of touched) refreshIncidentCounts(db, fp, scan.scannedAt);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { skipped: false, newCritical: [...new Set(newCritical)] };
  }

  function queryIncidents(filter: IncidentFilter, fetchLimit: number): DoctorIncident[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    if (filter.severity) { clauses.push('severity = ?'); params.push(filter.severity); }
    if (filter.category) { clauses.push('category = ?'); params.push(filter.category); }
    if (filter.audience === 'operator') clauses.push(`category IN (${OP_CAT_SQL})`);
    else if (filter.audience === 'internal') clauses.push(`category NOT IN (${OP_CAT_SQL})`);
    if (filter.since !== undefined) { clauses.push('last_seen >= ?'); params.push(filter.since); }
    if (filter.after) {
      clauses.push(`(${SEVERITY_RANK_SQL} > ? OR (${SEVERITY_RANK_SQL} = ? AND (last_seen < ? OR (last_seen = ? AND fingerprint > ?))))`);
      params.push(filter.after.severityRank, filter.after.severityRank, filter.after.lastSeen, filter.after.lastSeen, filter.after.fingerprint);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM incidents ${where} ORDER BY ${SEVERITY_RANK_SQL} ASC, last_seen DESC, fingerprint ASC LIMIT ?`).all(...params, fetchLimit) as DbRow[];
    return rows.map(toIncident);
  }

  function listIncidents(filter: IncidentFilter = {}): DoctorIncident[] {
    return queryIncidents(filter, Math.min(200, Math.max(1, filter.limit ?? 50)));
  }

  function listIncidentsPage(filter: IncidentFilter = {}): { incidents: DoctorIncident[]; nextCursor?: IncidentCursor } {
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
    const rows = queryIncidents(filter, limit + 1);
    const incidents = rows.slice(0, limit);
    const tail = incidents.at(-1);
    return {
      incidents,
      ...(rows.length > limit && tail && { nextCursor: { severityRank: severityRank(tail.severity), lastSeen: tail.lastSeen, fingerprint: tail.fingerprint } }),
    };
  }

  function getIncident(fingerprint: string): DoctorIncident | undefined {
    const row = db.prepare('SELECT * FROM incidents WHERE fingerprint = ?').get(fingerprint) as DbRow | undefined;
    return row ? toIncident(row) : undefined;
  }

  function listOccurrences(fingerprint: string, limit = 20): DoctorOccurrence[] {
    const rows = db.prepare('SELECT * FROM occurrences WHERE fingerprint = ? ORDER BY seen_at DESC LIMIT ?').all(fingerprint, Math.min(100, Math.max(1, limit))) as DbRow[];
    return rows.map(toOccurrence);
  }

  function listSessionOccurrences(sessionKey: string, limit = 50): DoctorOccurrence[] {
    const rows = db.prepare('SELECT * FROM occurrences WHERE session_key = ? ORDER BY seen_at DESC LIMIT ?').all(sessionKey, Math.min(100, Math.max(1, limit))) as DbRow[];
    return rows.map(toOccurrence);
  }

  function ackIncident(fingerprint: string, status: IncidentStatus, note: string | null, atMs: number): boolean {
    const res = db.prepare('UPDATE incidents SET status = ?, ack_note = ?, acked_at = ?, updated_at = ? WHERE fingerprint = ?')
      .run(status, note, status === 'open' ? null : atMs, atMs, fingerprint);
    return res.changes > 0;
  }

  function setFixSession(fingerprint: string, sessionKey: string | null, atMs: number): boolean {
    const res = db.prepare('UPDATE incidents SET fix_session_key = ?, updated_at = ? WHERE fingerprint = ?')
      .run(sessionKey, atMs, fingerprint);
    return res.changes > 0;
  }

  function summary(sinceMs?: number) {
    const open = listIncidents({ status: 'open', since: sinceMs, limit: 100 });
    const countRow = (sinceMs !== undefined
      ? db.prepare(`
          SELECT count(*) AS total,
                 sum(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END) AS crit,
                 sum(CASE WHEN severity = 'warn' THEN 1 ELSE 0 END) AS warn,
                 sum(CASE WHEN category IN (${OP_CAT_SQL}) THEN 1 ELSE 0 END) AS op,
                 sum(CASE WHEN category NOT IN (${OP_CAT_SQL}) THEN 1 ELSE 0 END) AS internal
          FROM incidents WHERE status = 'open' AND last_seen >= ?
        `).get(sinceMs)
      : db.prepare(`
          SELECT count(*) AS total,
                 sum(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END) AS crit,
                 sum(CASE WHEN severity = 'warn' THEN 1 ELSE 0 END) AS warn,
                 sum(CASE WHEN category IN (${OP_CAT_SQL}) THEN 1 ELSE 0 END) AS op,
                 sum(CASE WHEN category NOT IN (${OP_CAT_SQL}) THEN 1 ELSE 0 END) AS internal
          FROM incidents WHERE status = 'open'
        `).get()) as DbRow;
    const scannedRow = (sinceMs !== undefined
      ? db.prepare('SELECT count(*) AS total, sum(silent_success) AS silent FROM scanned_sessions WHERE scanned_at >= ?').get(sinceMs)
      : db.prepare('SELECT count(*) AS total, sum(silent_success) AS silent FROM scanned_sessions').get()) as DbRow;
    return {
      scannedSessions: num(scannedRow.total),
      silentSuccessSessions: num(scannedRow.silent),
      openTotal: num(countRow.total),
      openCritical: num(countRow.crit),
      openWarn: num(countRow.warn),
      openOperator: num(countRow.op),
      openInternal: num(countRow.internal),
      incidents: open,
    };
  }

  return {
    getScanned,
    recordSessionScan,
    listIncidents,
    listIncidentsPage,
    getIncident,
    listOccurrences,
    listSessionOccurrences,
    ackIncident,
    setFixSession,
    summary,
    close: () => db.close(),
  };
}
