import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

/** Opens a writable SQLite database with WAL + performance PRAGMAs (skipped for :memory:) and optional schema DDL. */
export function openSqlite(path: string, schema?: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;');
  }
  if (schema) db.exec(schema);
  return db;
}

/** Returns a memoized `prepare(sql)` function bound to `db` so hot queries avoid reparsing SQL. */
export function prepareCache(db: DatabaseSync): (sql: string) => StatementSync {
  const cache = new Map<string, StatementSync>();
  return (sql: string) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql)!;
}

/** Runs `fn` inside a SQLite transaction (re-entrant if already in one), rolling back on error. */
export function withTransaction<T>(db: DatabaseSync, fn: () => T, mode: 'DEFERRED' | 'IMMEDIATE' = 'DEFERRED'): T {
  if (db.isTransaction) return fn();
  db.exec(mode === 'IMMEDIATE' ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/** Ensures each `[column, definition]` exists on `table`, running `ALTER TABLE ADD COLUMN` only when absent. */
export function ensureColumns(db: DatabaseSync, table: string, cols: ReadonlyArray<readonly [string, string]>): void {
  const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
  for (const [name, def] of cols) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  }
}
