import { DatabaseSync } from 'node:sqlite';

export type AccountRecord = {
  email: string;
  label: string;
  refreshToken: string;
  scopes: string[];
  connectedAt: number;
  lastError: string | null;
  isDefault: boolean;
};

export type PublicAccount = Omit<AccountRecord, 'refreshToken'>;

type RawAccount = {
  email: string;
  label: string;
  refresh_token: string;
  scopes: string;
  connected_at: number;
  last_error: string | null;
  is_default: number;
};

const toRecord = (r: RawAccount): AccountRecord => ({
  email: r.email,
  label: r.label,
  refreshToken: r.refresh_token,
  scopes: r.scopes ? r.scopes.split(' ').filter(Boolean) : [],
  connectedAt: r.connected_at,
  lastError: r.last_error,
  isDefault: r.is_default === 1,
});

export const toPublicAccount = (r: AccountRecord): PublicAccount => ({
  email: r.email, label: r.label, scopes: r.scopes, connectedAt: r.connectedAt, lastError: r.lastError, isDefault: r.isDefault,
});

export type GoogleDb = ReturnType<typeof openGoogleDb>;

/** Opens the SQLite store for connected Google accounts and short-lived OAuth CSRF states. */
export function openGoogleDb(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS google_accounts (
      email TEXT PRIMARY KEY,
      label TEXT NOT NULL DEFAULT '',
      refresh_token TEXT NOT NULL,
      scopes TEXT NOT NULL,
      connected_at INTEGER NOT NULL,
      last_error TEXT,
      is_default INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      redirect_uri TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      popup INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS watch_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS seen_hooks (
      key TEXT PRIMARY KEY,
      seen_at INTEGER NOT NULL
    );
  `);
  const stateCols = db.prepare('PRAGMA table_info(oauth_states)').all() as Array<{ name: string }>;
  if (!stateCols.some((c) => c.name === 'popup')) {
    db.exec('ALTER TABLE oauth_states ADD COLUMN popup INTEGER NOT NULL DEFAULT 0');
  }

  const listAll = () => (db.prepare('SELECT * FROM google_accounts ORDER BY is_default DESC, connected_at ASC').all() as unknown as RawAccount[]).map(toRecord);

  function findAccount(ref: string): AccountRecord | undefined {
    const q = ref.trim().toLowerCase();
    if (!q) return undefined;
    return listAll().find((a) => a.email.toLowerCase() === q || (a.label && a.label.toLowerCase() === q));
  }

  return {
    close: () => db.close(),
    listAccounts: listAll,
    getAccount: findAccount,
    resolveAccount(ref?: string): { ok: true; account: AccountRecord } | { ok: false; error: string } {
      const all = listAll();
      if (!all.length) return { ok: false, error: 'No Google accounts connected. Connect one in Quack under Google.' };
      if (!ref?.trim()) {
        if (all.length === 1) return { ok: true, account: all[0]! };
        const names = all.map((a) => (a.label ? `${a.email} (${a.label})` : a.email)).join(', ');
        return { ok: false, error: `Multiple Google accounts connected (${names}); specify account.` };
      }
      const match = findAccount(ref);
      if (!match) {
        const names = all.map((a) => (a.label ? `${a.email} (${a.label})` : a.email)).join(', ');
        return { ok: false, error: `Unknown Google account "${ref}". Connected: ${names}` };
      }
      return { ok: true, account: match };
    },
    upsertAccount(input: { email: string; refreshToken: string; scopes: string[]; connectedAt: number; label?: string }) {
      const email = input.email.trim().toLowerCase();
      const existing = findAccount(email);
      const isDefault = existing ? (existing.isDefault ? 1 : 0) : listAll().length === 0 ? 1 : 0;
      const label = input.label !== undefined ? input.label.trim().slice(0, 40) : (existing?.label ?? '');
      db.prepare(`
        INSERT INTO google_accounts (email, label, refresh_token, scopes, connected_at, last_error, is_default)
        VALUES (?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(email) DO UPDATE SET
          label = excluded.label,
          refresh_token = excluded.refresh_token,
          scopes = excluded.scopes,
          connected_at = excluded.connected_at,
          last_error = NULL
      `).run(email, label, input.refreshToken, input.scopes.join(' '), input.connectedAt, isDefault);
      return findAccount(email)!;
    },
    updateAccount(email: string, patch: { label?: string; isDefault?: boolean }): AccountRecord | undefined {
      const target = findAccount(email);
      if (!target) return undefined;
      if (patch.label !== undefined) db.prepare('UPDATE google_accounts SET label = ? WHERE email = ?').run(patch.label.trim().slice(0, 40), target.email);
      if (patch.isDefault) {
        db.prepare('UPDATE google_accounts SET is_default = 0').run();
        db.prepare('UPDATE google_accounts SET is_default = 1 WHERE email = ?').run(target.email);
      }
      return findAccount(target.email);
    },
    setAccountError(email: string, error: string | null) {
      db.prepare('UPDATE google_accounts SET last_error = ? WHERE email = ?').run(error, email.toLowerCase());
    },
    removeAccount(email: string): AccountRecord | undefined {
      const target = findAccount(email);
      if (!target) return undefined;
      db.prepare('DELETE FROM google_accounts WHERE email = ?').run(target.email);
      if (target.isDefault) {
        const next = listAll()[0];
        if (next) db.prepare('UPDATE google_accounts SET is_default = 1 WHERE email = ?').run(next.email);
      }
      return target;
    },
    createState(state: string, now: number, redirectUri = '', popup = false) {
      db.prepare('INSERT INTO oauth_states (state, redirect_uri, created_at, popup) VALUES (?, ?, ?, ?)').run(state, redirectUri, now, popup ? 1 : 0);
    },
    // Consumes a CSRF state atomically; expired states are swept first so replayed or stale callbacks fail.
    consumeState(state: string, now: number, ttlMs: number): { ok: true; redirectUri: string; popup: boolean } | { ok: false } {
      db.prepare('DELETE FROM oauth_states WHERE created_at < ?').run(now - ttlMs);
      const row = db.prepare('DELETE FROM oauth_states WHERE state = ? RETURNING redirect_uri, popup').get(state) as { redirect_uri: string; popup: number } | undefined;
      return row ? { ok: true, redirectUri: row.redirect_uri, popup: row.popup === 1 } : { ok: false };
    },
    getWatchState(key: string): string | undefined {
      const row = db.prepare('SELECT value FROM watch_state WHERE key = ?').get(key) as { value: string } | undefined;
      return row?.value;
    },
    setWatchState(key: string, value: string, at: number) {
      db.prepare('INSERT INTO watch_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, value, at);
    },
    hasSeenHook(key: string): boolean {
      return db.prepare('SELECT 1 FROM seen_hooks WHERE key = ?').get(key) !== undefined;
    },
    markSeenHook(key: string, at: number) {
      db.prepare('INSERT OR IGNORE INTO seen_hooks (key, seen_at) VALUES (?, ?)').run(key, at);
    },
    pruneSeenHooks(keepLatest = 5000) {
      db.prepare('DELETE FROM seen_hooks WHERE key NOT IN (SELECT key FROM seen_hooks ORDER BY seen_at DESC LIMIT ?)').run(keepLatest);
    },
  };
}
