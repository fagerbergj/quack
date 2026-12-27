import { randomBytes } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openSqlite, prepareCache, safeEqual } from '@quack/sdk';
import { resolveCapacityBucket } from './limits.ts';

/** Thrown when a caller supplies an `X-Lease-Token` that does not match the active lease. */
export class LeaseTokenMismatchError extends Error {}

/** A holder's place on an endpoint; `expireTime` and `leaseToken` are absent on an endpoint with no configured capacity, which keeps no row. */
export type Lease = ({ state: 'granted' } | { state: 'queued'; ahead: number }) & { expireTime?: string; leaseToken?: string };
export type LedgerConfig = {
  dbPath: string;
  /** Capacity per model endpoint (a provider id); an endpoint with no entry is not gated. */
  capacity: Record<string, number>;
  /** A holder or waiter not heard from within this long is gone. */
  ttlMs: number;
  now: () => number;
  /** Times held acquires and wakes them at the next expiry; returns the cancel. */
  setTimer: (fn: () => void, ms: number) => () => void;
};

// Grant waits kept per endpoint for the operate view; older ones are dropped as new ones land.
const WAIT_HISTORY = 100;
/** The longest an acquire is held; the client then asks again. */
export const HOLD_MS = 25_000;

type Waiter = { endpoint: string; holder: string; ahead: number; done: (lease: Lease) => void };

type Entry = { seq: number; holder: string; state: 'held' | 'waiting'; since: number; expires: number; token: string | null };

const newToken = () => randomBytes(24).toString('base64url');

// One row per holder or waiter. Every call first drops expired rows and promotes waiters FIFO,
// so a crashed holder frees its place by the clock alone and no timer runs in the service.
export class LeaseLedger {
  readonly #db: DatabaseSync;
  readonly #stmt: (sql: string) => StatementSync;
  readonly #config: LedgerConfig;
  readonly #waiters = new Set<Waiter>();
  // Per endpoint with waiters, the timer that wakes them at the next row's expiry: no request would notice it otherwise.
  readonly #expiry = new Map<string, () => void>();

  constructor(config: LedgerConfig) {
    this.#config = config;
    this.#db = openSqlite(config.dbPath, `
      CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL, holder TEXT NOT NULL, state TEXT NOT NULL, since INTEGER NOT NULL, expires INTEGER NOT NULL, token TEXT, UNIQUE (endpoint, holder));
      CREATE TABLE IF NOT EXISTS waits (endpoint TEXT NOT NULL, holder TEXT NOT NULL, queued INTEGER NOT NULL, granted INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_waits_endpoint ON waits(endpoint);
    `);
    const cols = this.#db.prepare('PRAGMA table_info(entries)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'token')) this.#db.exec('ALTER TABLE entries ADD COLUMN token TEXT');
    this.#stmt = prepareCache(this.#db);
  }

  #tx<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.#db.exec('COMMIT');
      return out;
    } catch (err) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  close() {
    for (const cancel of this.#expiry.values()) cancel();
    for (const w of this.#waiters) w.done({ state: 'queued', ahead: w.ahead });
    this.#db.close();
  }

  #bucket = (endpoint: string) => resolveCapacityBucket(endpoint, this.#config.capacity);

  capacity = (): Record<string, number> => ({ ...this.#config.capacity });

  gated = (endpoint: string) => this.#bucket(endpoint) !== undefined;

  #sweep(endpoint: string) {
    this.#tx(() => {
      // A held acquire's open request is its heartbeat, so its place never lapses while it waits.
      for (const w of this.#waiters) if (w.endpoint === endpoint) this.#touch(endpoint, w.holder);
      const now = this.#config.now();
      this.#stmt('DELETE FROM entries WHERE endpoint = ? AND expires <= ?').run(endpoint, now);
      const held = (this.#stmt("SELECT COUNT(*) AS n FROM entries WHERE endpoint = ? AND state = 'held'").get(endpoint) as { n: number }).n;
      const free = (this.#config.capacity[endpoint] ?? 0) - held;
      if (free <= 0) return;
      const next = this.#stmt("SELECT holder, since FROM entries WHERE endpoint = ? AND state = 'waiting' ORDER BY seq LIMIT ?").all(endpoint, free) as Array<{ holder: string; since: number }>;
      const promoteStmt = this.#stmt("UPDATE entries SET state = 'held', expires = ? WHERE endpoint = ? AND holder = ?");
      const waitStmt = this.#stmt('INSERT INTO waits (endpoint, holder, queued, granted) VALUES (?, ?, ?, ?)');
      for (const w of next) {
        promoteStmt.run(now + this.#config.ttlMs, endpoint, w.holder);
        waitStmt.run(endpoint, w.holder, w.since, now);
      }
      if (next.length) this.#stmt('DELETE FROM waits WHERE endpoint = ? AND rowid NOT IN (SELECT rowid FROM waits WHERE endpoint = ? ORDER BY rowid DESC LIMIT ?)').run(endpoint, endpoint, WAIT_HISTORY);
    });
  }

  #get(endpoint: string, holder: string) {
    return this.#stmt('SELECT * FROM entries WHERE endpoint = ? AND holder = ?').get(endpoint, holder) as Entry | undefined;
  }

  #touch(endpoint: string, holder: string) {
    this.#stmt('UPDATE entries SET expires = ? WHERE endpoint = ? AND holder = ?').run(this.#config.now() + this.#config.ttlMs, endpoint, holder);
  }

  #view(endpoint: string, e: Entry, withToken = false): Lease {
    const expireTime = new Date(e.expires).toISOString();
    const token = withToken && e.token ? { leaseToken: e.token } : {};
    if (e.state === 'held') return { state: 'granted', expireTime, ...token };
    const ahead = this.#db.prepare("SELECT COUNT(*) AS n FROM entries WHERE endpoint = ? AND state = 'waiting' AND seq < ?").get(endpoint, e.seq) as { n: number };
    return { state: 'queued', ahead: ahead.n, expireTime, ...token };
  }

  #verifyToken(e: Entry, token: string | undefined) {
    if (token === undefined) return;
    if (!e.token || !safeEqual(token, e.token)) throw new LeaseTokenMismatchError('lease token does not match the held lease');
  }

  /** The holder's lease, or undefined when a gated endpoint has no row for it; an ungated endpoint is always granted. */
  lease(endpoint: string, holder: string): Lease | undefined {
    const key = this.#bucket(endpoint);
    if (!key) return { state: 'granted' };
    this.#sweep(key);
    const e = this.#get(key, holder);
    return e && this.#view(key, e);
  }

  /** Idempotent: a holder that already has a place keeps it, so a restarted session never holds two. */
  acquire(endpoint: string, holder: string): Lease {
    const key = this.#bucket(endpoint);
    if (!key) return { state: 'granted' };
    const lease = this.#tx(() => {
      this.#sweep(key);
      const existing = this.#get(key, holder);
      if (existing) {
        this.#touch(key, holder);
        if (!existing.token) this.#stmt('UPDATE entries SET token = ? WHERE endpoint = ? AND holder = ?').run(newToken(), key, holder);
      } else {
        const now = this.#config.now();
        this.#stmt("INSERT INTO entries (endpoint, holder, state, since, expires, token) VALUES (?, ?, 'waiting', ?, ?, ?)").run(key, holder, now, now + this.#config.ttlMs, newToken());
        this.#sweep(key);
      }
      return this.#view(key, this.#get(key, holder)!, true);
    });
    this.#settle(key);
    return lease;
  }

  /** An acquire held while the holder is queued with `ahead` places before it: it answers on a grant, a move up the queue, or after HOLD_MS.
   * An abort (the client went away) drops the place, so it is never granted to a gone client. */
  wait(endpoint: string, holder: string, ahead: number, signal?: AbortSignal): Promise<Lease> {
    signal?.throwIfAborted();
    const key = this.#bucket(endpoint);
    if (!key) return Promise.resolve({ state: 'granted' });
    const now = this.acquire(key, holder);
    if (now.state === 'granted' || now.ahead !== ahead) return Promise.resolve(now);
    return new Promise((resolve, reject) => {
      const w: Waiter = { endpoint: key, holder, ahead, done: (lease) => (end(), resolve(lease)) };
      const timeout = this.#config.setTimer(() => w.done(this.acquire(key, holder)), HOLD_MS);
      const gone = () => {
        end();
        // Another request of the same holder (a restarted process) keeps the place.
        if (![...this.#waiters].some((o) => o.endpoint === key && o.holder === holder)) this.release(key, holder);
        reject(signal!.reason);
      };
      const end = () => (this.#waiters.delete(w), timeout(), signal?.removeEventListener('abort', gone));
      this.#waiters.add(w);
      signal?.addEventListener('abort', gone, { once: true });
      this.#armExpiry(key);
    });
  }

  /** Extends a held lease; a queued one is answered unchanged, and undefined means the lease is gone (lapsed, possibly regranted). */
  heartbeat(endpoint: string, holder: string, token?: string): Lease | undefined {
    const key = this.#bucket(endpoint);
    if (!key) return { state: 'granted' };
    this.#sweep(key);
    // Its sweep may have expired a holder and promoted a waiter.
    this.#settle(key);
    const e = this.#get(key, holder);
    if (!e) return undefined;
    this.#verifyToken(e, token);
    if (e.state !== 'held') return this.#view(key, e);
    this.#touch(key, holder);
    return this.#view(key, this.#get(key, holder)!);
  }

  release(endpoint: string, holder: string, token?: string) {
    const key = this.#bucket(endpoint);
    if (!key) return;
    this.#tx(() => {
      if (token !== undefined) {
        this.#sweep(key);
        const e = this.#get(key, holder);
        if (!e) return;
        this.#verifyToken(e, token);
      }
      this.#stmt('DELETE FROM entries WHERE endpoint = ? AND holder = ?').run(key, holder);
      this.#sweep(key);
    });
    this.#settle(key);
  }

  // Answers each held acquire on the endpoint whose place changed; a waiter whose row is gone waits for its abort or timeout.
  #settle(endpoint: string) {
    for (const w of this.#waiters) {
      const e = w.endpoint === endpoint ? this.#get(endpoint, w.holder) : undefined;
      const lease = e && this.#view(endpoint, e, true);
      if (lease && (lease.state === 'granted' || lease.ahead !== w.ahead)) w.done(lease);
    }
    this.#armExpiry(endpoint);
  }

  #armExpiry(endpoint: string) {
    this.#expiry.get(endpoint)?.();
    this.#expiry.delete(endpoint);
    if (![...this.#waiters].some((w) => w.endpoint === endpoint)) return;
    const { at } = this.#stmt('SELECT MIN(expires) AS at FROM entries WHERE endpoint = ?').get(endpoint) as { at: number | null };
    if (at === null) return;
    this.#expiry.set(endpoint, this.#config.setTimer(() => (this.#expiry.delete(endpoint), this.#sweep(endpoint), this.#settle(endpoint)), Math.max(0, at - this.#config.now())));
  }

  /** Each gated endpoint's holders, waiters and recent wait durations, for the operate view. */
  endpoints() {
    return Object.entries(this.#config.capacity)
      .filter(([, limit]) => limit > 0)
      .map(([endpoint]) => this.endpoint(endpoint)!);
  }

  endpoint(endpoint: string) {
    const key = this.#bucket(endpoint);
    if (!key) return undefined;
    this.#sweep(key);
    const rows = this.#stmt('SELECT holder, state FROM entries WHERE endpoint = ? ORDER BY seq').all(key) as Array<{ holder: string; state: string }>;
    const waits = this.#stmt('SELECT holder, granted - queued AS ms FROM waits WHERE endpoint = ? ORDER BY rowid DESC LIMIT ?').all(key, WAIT_HISTORY) as Array<{ holder: string; ms: number }>;
    return { endpoint: key, capacity: this.#config.capacity[key]!, held: rows.filter((r) => r.state === 'held').map((r) => r.holder), waiting: rows.filter((r) => r.state === 'waiting').map((r) => r.holder), waits };
  }
}
