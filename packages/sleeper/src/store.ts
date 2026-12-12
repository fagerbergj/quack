import { DatabaseSync } from 'node:sqlite';

export type SnapshotRow = { league: string; date: string; takenAt: string; data: unknown };

/** League store on the service's volume: snapshots are kept indefinitely. */
export function openStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (league TEXT NOT NULL, date TEXT NOT NULL, taken_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (league, date));
    CREATE TABLE IF NOT EXISTS watch_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const insert = db.prepare('INSERT OR IGNORE INTO snapshots (league, date, taken_at, data) VALUES (?, ?, ?, ?)');
  type Raw = { league: string; date: string; taken_at: string; data: string };
  const row = (r: Raw): SnapshotRow => ({ league: r.league, date: r.date, takenAt: r.taken_at, data: JSON.parse(r.data) });

  return {
    /** Stores the first snapshot of a day; a later one for the same day changes nothing. Returns whether it was stored. */
    saveSnapshot(league: string, date: string, takenAt: string, data: unknown): boolean {
      return insert.run(league, date, takenAt, JSON.stringify(data)).changes > 0;
    },
    snapshot(league: string, date: string): SnapshotRow | undefined {
      const r = db.prepare('SELECT * FROM snapshots WHERE league = ? AND date = ?').get(league, date) as Raw | undefined;
      return r && row(r);
    },
    /** Up to limit dates, newest first and strictly older than after; a snapshot is fetched by date. */
    history(league: string, limit: number, after = '\uffff'): Array<{ date: string; takenAt: string }> {
      const rows = db.prepare('SELECT date, taken_at FROM snapshots WHERE league = ? AND date < ? ORDER BY date DESC LIMIT ?').all(league, after, limit) as Array<{ date: string; taken_at: string }>;
      return rows.map((r) => ({ date: r.date, takenAt: r.taken_at }));
    },
    getState(key: string): string | undefined {
      const r = db.prepare('SELECT value FROM watch_state WHERE key = ?').get(key) as { value: string } | undefined;
      return r?.value;
    },
    setState(key: string, value: string) {
      db.prepare('INSERT INTO watch_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    },
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
