import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openSqlite } from '@quack/sdk';
import type {
  Action,
  CheckItem,
  Checkup,
  CheckupResult,
  CheckupScope,
  CleanupFailure,
  CleanupJob,
  CleanupTarget,
  Counts,
  Diagnosis,
  EvidenceItem,
  OverallStatus,
  Run,
  Signal,
  SignalRecordInput,
  SignalSeverity,
  SignalState,
} from './types.ts';

const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  checked_at TEXT NOT NULL,
  overall_status TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  checks_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_created ON snapshots(created_at DESC);

CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  fingerprint TEXT UNIQUE NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  why_it_matters TEXT NOT NULL,
  severity TEXT NOT NULL,
  state TEXT NOT NULL,
  source TEXT NOT NULL,
  subject_id TEXT,
  subject_type TEXT,
  http_status INTEGER,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  actions_json TEXT NOT NULL DEFAULT '[]',
  diagnosis_json TEXT,
  dismiss_note TEXT,
  dismissed_at INTEGER,
  resolved_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_signals_state_seen ON signals(state, last_seen_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_signals_seen_id ON signals(last_seen_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  snapshot_id TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS checkups (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  session_key TEXT,
  summary TEXT,
  results_json TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS cleanup_jobs (
  id TEXT PRIMARY KEY,
  preview_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  status TEXT NOT NULL,
  total_targets INTEGER NOT NULL,
  completed_targets INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL,
  reclaimed_bytes INTEGER NOT NULL DEFAULT 0,
  targets_json TEXT NOT NULL,
  deleted_json TEXT NOT NULL DEFAULT '[]',
  failed_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  error TEXT
);
`;

type DbRow = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const optStr = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : Number(v ?? 0));
const optNum = (v: unknown) => (typeof v === 'number' ? v : undefined);
const iso = (ms: number) => new Date(ms).toISOString();

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function migrateLegacyTables(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  if ((row?.user_version ?? 0) >= SCHEMA_VERSION) return;
  db.exec('DROP TABLE IF EXISTS scanned_sessions; DROP TABLE IF EXISTS incidents; DROP TABLE IF EXISTS occurrences;');
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
}

function ensureDismissAction(id: string, actions: Action[]): Action[] {
  const withIds = actions.map((a) => (a.type === 'dismiss' || a.type === 'open_fix_pr' ? { ...a, signalId: a.signalId ?? id } : a));
  if (withIds.some((a) => a.type === 'dismiss')) return withIds;
  return [...withIds, { type: 'dismiss', label: 'Dismiss', signalId: id }];
}

function toSignal(r: DbRow): Signal {
  const id = str(r.id);
  const evidence = parseJson<EvidenceItem[]>(r.evidence_json, []);
  const actions = ensureDismissAction(id, parseJson<Action[]>(r.actions_json, []));
  const diagnosis = parseJson<Diagnosis | undefined>(r.diagnosis_json, undefined);
  const dismissedAt = optNum(r.dismissed_at);
  const resolvedAt = optNum(r.resolved_at);
  return {
    id,
    fingerprint: str(r.fingerprint),
    kind: str(r.kind),
    title: str(r.title),
    whyItMatters: str(r.why_it_matters),
    severity: str(r.severity) as SignalSeverity,
    state: str(r.state) as SignalState,
    source: str(r.source),
    ...(optStr(r.subject_id) && { subjectId: optStr(r.subject_id) }),
    ...(optStr(r.subject_type) && { subjectType: optStr(r.subject_type) }),
    ...(optNum(r.http_status) !== undefined && { httpStatus: optNum(r.http_status) }),
    firstSeenAt: iso(num(r.first_seen_at)),
    lastSeenAt: iso(num(r.last_seen_at)),
    occurrenceCount: Math.max(1, num(r.occurrence_count)),
    ...(evidence.length > 0 && { evidence }),
    actions,
    ...(diagnosis && { diagnosis }),
    ...(dismissedAt !== undefined && { dismissedAt: iso(dismissedAt) }),
    ...(resolvedAt !== undefined && { resolvedAt: iso(resolvedAt) }),
  };
}

export type StoredSnapshot = {
  snapshotId: string;
  runId?: string;
  checkedAt: string;
  overallStatus: OverallStatus;
  counts: Counts;
  checks: CheckItem[];
};

export type SignalCursor = { lastSeenAt: number; id: string };

export type SignalFilter = {
  state?: SignalState | 'all';
  severity?: SignalSeverity;
  kind?: string;
  limit?: number;
  after?: SignalCursor;
};

export type DoctorDb = ReturnType<typeof openDoctorDb>;

function toSnapshot(r: DbRow): StoredSnapshot {
  return {
    snapshotId: str(r.id),
    ...(optStr(r.run_id) && { runId: optStr(r.run_id) }),
    checkedAt: str(r.checked_at),
    overallStatus: str(r.overall_status) as OverallStatus,
    counts: parseJson<Counts>(r.counts_json, {
      checksTotal: 0, passing: 0, warning: 0, failing: 0, skipped: 0, activeSignals: 0, criticalSignals: 0, warningSignals: 0,
    }),
    checks: parseJson<CheckItem[]>(r.checks_json, []),
  };
}

function toRun(r: DbRow): Run {
  return {
    id: str(r.id),
    status: str(r.status) as Run['status'],
    trigger: str(r.trigger) as Run['trigger'],
    startedAt: str(r.started_at),
    ...(optStr(r.completed_at) && { completedAt: optStr(r.completed_at) }),
    ...(optStr(r.snapshot_id) && { snapshotId: optStr(r.snapshot_id) }),
    ...(optStr(r.error) && { error: optStr(r.error) }),
  };
}

function toCheckup(r: DbRow): Checkup {
  const results = parseJson<CheckupResult[] | undefined>(r.results_json, undefined);
  return {
    id: str(r.id),
    status: str(r.status) as Checkup['status'],
    trigger: str(r.trigger) as Checkup['trigger'],
    scope: parseJson<CheckupScope>(r.scope_json, {}),
    startedAt: str(r.started_at),
    ...(optStr(r.completed_at) && { completedAt: optStr(r.completed_at) }),
    ...(optStr(r.session_key) && { sessionKey: optStr(r.session_key) }),
    ...(optStr(r.summary) && { summary: optStr(r.summary) }),
    ...(results !== undefined && { results }),
    ...(optStr(r.error) && { error: optStr(r.error) }),
  };
}

type CleanupJobSnapshotFields = Pick<CleanupJob, 'check' | 'overallStatus' | 'counts' | 'checkedAt' | 'snapshotId'>;

function toCleanupJob(r: DbRow): CleanupJob {
  const deleted = parseJson<CleanupTarget[]>(r.deleted_json, []);
  const failed = parseJson<CleanupFailure[]>(r.failed_json, []);
  const res = parseJson<CleanupJobSnapshotFields | undefined>(r.result_json, undefined);
  return {
    id: str(r.id),
    previewId: str(r.preview_id),
    checkId: str(r.check_id),
    status: str(r.status) as CleanupJob['status'],
    totalTargets: num(r.total_targets),
    completedTargets: num(r.completed_targets),
    totalBytes: num(r.total_bytes),
    reclaimedBytes: num(r.reclaimed_bytes),
    deleted,
    ...(failed.length > 0 && { failed }),
    startedAt: str(r.started_at),
    ...(optStr(r.completed_at) && { completedAt: optStr(r.completed_at) }),
    ...(res?.check && { check: res.check }),
    ...(res?.overallStatus && { overallStatus: res.overallStatus }),
    ...(res?.counts && { counts: res.counts }),
    ...(res?.checkedAt && { checkedAt: res.checkedAt }),
    ...(res?.snapshotId && { snapshotId: res.snapshotId }),
    ...(optStr(r.error) && { error: optStr(r.error) }),
  };
}

/** Opens the Doctor v2 SQLite database, cleanly dropping any legacy v1 incident tables. */
export function openDoctorDb(dbPath: string) {
  const db = openSqlite(dbPath, SCHEMA);
  migrateLegacyTables(db);

  function getLatestSnapshot(): StoredSnapshot | undefined {
    const row = db.prepare('SELECT * FROM snapshots ORDER BY created_at DESC, rowid DESC LIMIT 1').get() as DbRow | undefined;
    return row ? toSnapshot(row) : undefined;
  }

  function saveSnapshot(snap: StoredSnapshot, createdAtMs: number): void {
    db.prepare(`
      INSERT OR REPLACE INTO snapshots (id, run_id, checked_at, overall_status, counts_json, checks_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(snap.snapshotId, snap.runId ?? null, snap.checkedAt, snap.overallStatus, JSON.stringify(snap.counts), JSON.stringify(snap.checks), createdAtMs);
    db.prepare('DELETE FROM snapshots WHERE id NOT IN (SELECT id FROM snapshots ORDER BY created_at DESC, rowid DESC LIMIT 10)').run();
  }

  function recordSignal(input: SignalRecordInput, nowMs: number): { signal: Signal; revivedOrNew: boolean } {
    const existing = db.prepare('SELECT * FROM signals WHERE fingerprint = ?').get(input.fingerprint) as DbRow | undefined;
    if (!existing) {
      const id = `sig_${randomUUID().slice(0, 12)}`;
      const actions = ensureDismissAction(id, input.actions);
      db.prepare(`
        INSERT INTO signals (
          id, fingerprint, kind, title, why_it_matters, severity, state, source,
          subject_id, subject_type, http_status, first_seen_at, last_seen_at,
          occurrence_count, evidence_json, actions_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `).run(
        id, input.fingerprint, input.kind, input.title, input.whyItMatters, input.severity,
        input.source, input.subjectId ?? null, input.subjectType ?? null, input.httpStatus ?? null,
        nowMs, nowMs, JSON.stringify(input.evidence ?? []), JSON.stringify(actions), nowMs,
      );
      return { signal: getSignal(id)!, revivedOrNew: true };
    }
    const id = str(existing.id);
    const wasActive = str(existing.state) === 'active';
    const actions = ensureDismissAction(id, input.actions);
    const nextSeverity: SignalSeverity = input.severity === 'critical' || str(existing.severity) === 'critical' ? 'critical' : 'warning';
    db.prepare(`
      UPDATE signals SET
        title = ?, why_it_matters = ?, severity = ?, state = 'active',
        subject_id = COALESCE(?, subject_id), subject_type = COALESCE(?, subject_type),
        http_status = COALESCE(?, http_status), last_seen_at = ?,
        occurrence_count = occurrence_count + 1, evidence_json = ?, actions_json = ?,
        dismiss_note = NULL, dismissed_at = NULL, resolved_at = NULL, updated_at = ?
      WHERE id = ?
    `).run(
      input.title, input.whyItMatters, nextSeverity, input.subjectId ?? null, input.subjectType ?? null,
      input.httpStatus ?? null, nowMs, JSON.stringify(input.evidence ?? []), JSON.stringify(actions), nowMs, id,
    );
    return { signal: getSignal(id)!, revivedOrNew: !wasActive };
  }

  function expireQuietSignals(nowMs: number, expireAfterMs: number): number {
    if (expireAfterMs <= 0) return 0;
    const cutoff = nowMs - expireAfterMs;
    // Expire active transient signals without a paired check after the configured quiet window.
    const res = db.prepare(`
      UPDATE signals SET state = 'resolved', resolved_at = ?, updated_at = ?
      WHERE state = 'active' AND (subject_type IS NULL OR subject_type != 'check') AND last_seen_at <= ?
    `).run(nowMs, nowMs, cutoff);
    return Number(res.changes);
  }

  function resolveSignalsForCheck(checkId: string, nowMs: number): number {
    const res = db.prepare(`
      UPDATE signals SET state = 'resolved', resolved_at = ?, updated_at = ?
      WHERE state = 'active' AND subject_type = 'check' AND subject_id = ?
    `).run(nowMs, nowMs, checkId);
    return Number(res.changes);
  }

  function listActiveSignals(nowMs: number, expireAfterMs: number): Signal[] {
    expireQuietSignals(nowMs, expireAfterMs);
    const rows = db.prepare(`
      SELECT * FROM signals WHERE state = 'active'
      ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END ASC, last_seen_at DESC, id ASC
    `).all() as DbRow[];
    return rows.map(toSignal);
  }

  function getSignal(id: string): Signal | undefined {
    const row = db.prepare('SELECT * FROM signals WHERE id = ?').get(id) as DbRow | undefined;
    return row ? toSignal(row) : undefined;
  }

  function dismissSignal(id: string, note: string | null, nowMs: number): { outcome: 'dismissed' | 'already_dismissed'; signal: Signal } | { outcome: 'not_found' } | { outcome: 'resolved' } {
    const existing = db.prepare('SELECT * FROM signals WHERE id = ?').get(id) as DbRow | undefined;
    if (!existing) return { outcome: 'not_found' };
    const state = str(existing.state) as SignalState;
    if (state === 'resolved') return { outcome: 'resolved' };
    if (state === 'dismissed') return { outcome: 'already_dismissed', signal: toSignal(existing) };
    db.prepare(`
      UPDATE signals SET state = 'dismissed', dismiss_note = ?, dismissed_at = ?, updated_at = ? WHERE id = ?
    `).run(note, nowMs, nowMs, id);
    return { outcome: 'dismissed', signal: getSignal(id)! };
  }

  function listSignalsPage(filter: SignalFilter, nowMs: number, expireAfterMs: number): { items: Signal[]; nextCursor?: SignalCursor } {
    expireQuietSignals(nowMs, expireAfterMs);
    const limit = Math.min(100, Math.max(1, filter.limit ?? 50));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.state && filter.state !== 'all') { clauses.push('state = ?'); params.push(filter.state); }
    if (filter.severity) { clauses.push('severity = ?'); params.push(filter.severity); }
    if (filter.kind) { clauses.push('kind = ?'); params.push(filter.kind); }
    if (filter.after) {
      clauses.push('(last_seen_at < ? OR (last_seen_at = ? AND id > ?))');
      params.push(filter.after.lastSeenAt, filter.after.lastSeenAt, filter.after.id);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM signals ${where} ORDER BY last_seen_at DESC, id ASC LIMIT ?`).all(...params, limit + 1) as DbRow[];
    const slice = rows.slice(0, limit);
    const tail = slice.at(-1);
    return {
      items: slice.map(toSignal),
      ...(rows.length > limit && tail && { nextCursor: { lastSeenAt: num(tail.last_seen_at), id: str(tail.id) } }),
    };
  }

  function attachDiagnosisToSignal(signalId: string, diagnosis: Diagnosis, nowMs: number): boolean {
    const res = db.prepare('UPDATE signals SET diagnosis_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(diagnosis), nowMs, signalId);
    return res.changes > 0;
  }

  function saveRun(run: Run): void {
    db.prepare(`
      INSERT OR REPLACE INTO runs (id, status, trigger, started_at, completed_at, snapshot_id, error)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(run.id, run.status, run.trigger, run.startedAt, run.completedAt ?? null, run.snapshotId ?? null, run.error ?? null);
  }

  function getRun(id: string): Run | undefined {
    const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as DbRow | undefined;
    return row ? toRun(row) : undefined;
  }

  function recoverStaleRuns(nowMs: number): number {
    const res = db.prepare(`
      UPDATE runs SET status = 'failed', completed_at = ?, error = COALESCE(error, 'Interrupted by process restart')
      WHERE status IN ('queued', 'running')
    `).run(iso(nowMs));
    return Number(res.changes);
  }

  function saveCheckup(c: Checkup): void {
    db.prepare(`
      INSERT OR REPLACE INTO checkups (id, status, trigger, scope_json, started_at, completed_at, session_key, summary, results_json, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      c.id, c.status, c.trigger, JSON.stringify(c.scope), c.startedAt,
      c.completedAt ?? null, c.sessionKey ?? null, c.summary ?? null,
      c.results ? JSON.stringify(c.results) : null, c.error ?? null,
    );
  }

  function getCheckup(id: string): Checkup | undefined {
    const row = db.prepare('SELECT * FROM checkups WHERE id = ?').get(id) as DbRow | undefined;
    return row ? toCheckup(row) : undefined;
  }

  function saveCleanupJob(job: CleanupJob, targets: readonly CleanupTarget[]): void {
    const snap = job.check
      ? JSON.stringify({ check: job.check, overallStatus: job.overallStatus, counts: job.counts, checkedAt: job.checkedAt, snapshotId: job.snapshotId })
      : null;
    db.prepare(`
      INSERT OR REPLACE INTO cleanup_jobs (
        id, preview_id, check_id, status, total_targets, completed_targets,
        total_bytes, reclaimed_bytes, targets_json, deleted_json, failed_json,
        result_json, started_at, completed_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      job.id, job.previewId, job.checkId, job.status, job.totalTargets, job.completedTargets,
      job.totalBytes, job.reclaimedBytes, JSON.stringify(targets), JSON.stringify(job.deleted),
      JSON.stringify(job.failed ?? []), snap, job.startedAt, job.completedAt ?? null, job.error ?? null,
    );
  }

  function getCleanupJob(id: string): CleanupJob | undefined {
    const row = db.prepare('SELECT * FROM cleanup_jobs WHERE id = ?').get(id) as DbRow | undefined;
    return row ? toCleanupJob(row) : undefined;
  }

  function listIncompleteCleanupJobs(): Array<{ job: CleanupJob; targets: CleanupTarget[] }> {
    const rows = db.prepare(`SELECT * FROM cleanup_jobs WHERE status IN ('queued', 'running') ORDER BY started_at ASC`).all() as DbRow[];
    return rows.map((r) => ({ job: toCleanupJob(r), targets: parseJson<CleanupTarget[]>(r.targets_json, []) }));
  }

  return {
    getLatestSnapshot,
    saveSnapshot,
    recordSignal,
    expireQuietSignals,
    resolveSignalsForCheck,
    listActiveSignals,
    getSignal,
    dismissSignal,
    listSignalsPage,
    attachDiagnosisToSignal,
    saveRun,
    getRun,
    recoverStaleRuns,
    saveCheckup,
    getCheckup,
    saveCleanupJob,
    getCleanupJob,
    listIncompleteCleanupJobs,
    close: () => db.close(),
  };
}
