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
