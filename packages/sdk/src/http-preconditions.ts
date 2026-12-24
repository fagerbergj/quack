import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { sendProblem } from './http.ts';

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_TTL_MS = 15 * 60_000;

export type CachedIdempotentResponse = {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
};

export type IdempotencyCacheOptions = {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
};

export type IdempotencyLookup =
  | { status: 'miss'; bodyHash: string }
  | { status: 'replay'; response: CachedIdempotentResponse }
  | { status: 'conflict' };

type CacheEntry = {
  bodyHash: string;
  response: CachedIdempotentResponse;
  expiresAt: number;
};

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalize((value as { toJSON: () => unknown }).toJSON());
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src).sort()) {
    if (src[key] !== undefined) out[key] = canonicalize(src[key]);
  }
  return out;
}

function canonicalHash(value: unknown, encoding: 'hex' | 'base64url'): string {
  const serialized = JSON.stringify(canonicalize(value)) ?? 'undefined';
  return createHash('sha256').update(serialized).digest(encoding);
}

/** Computes a deterministic RFC 9110 weak ETag from a canonical JSON representation of `value`. */
export function weakEtag(value: unknown): string {
  return `W/"${canonicalHash(value, 'base64url').slice(0, 24)}"`;
}

function opaqueTag(tag: string): string | undefined {
  const trimmed = tag.trim();
  const body = trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
  return body.length >= 2 && body.startsWith('"') && body.endsWith('"') ? body : undefined;
}

function splitEntityTags(header: string): string[] {
  const tags: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ',' && !inQuotes) {
      tags.push(header.slice(start, i).trim());
      start = i + 1;
    }
  }
  tags.push(header.slice(start).trim());
  return tags.filter(Boolean);
}

/** Returns true when `If-Match` is explicitly provided and does not weakly match `currentEtag` (RFC 9110 §13.1.1). */
export function ifMatchFails(ifMatchHeader: string | string[] | undefined, currentEtag: string): boolean {
  if (ifMatchHeader === undefined) return false;
  const raw = (Array.isArray(ifMatchHeader) ? ifMatchHeader.join(', ') : ifMatchHeader).trim();
  if (!raw) return true;
  if (raw === '*') return false;
  const currentOpaque = opaqueTag(currentEtag);
  if (!currentOpaque) return true;
  for (const part of splitEntityTags(raw)) {
    if (part === '*') return false;
    if (opaqueTag(part) === currentOpaque) return false;
  }
  return true;
}

/** Returns true when a request opts into RFC 7240 `Prefer: respond-async` or `?async=true`. */
export function wantsAsync(req: { headers?: NodeJS.Dict<string | string[] | undefined> }, url: URL): boolean {
  if (url.searchParams.get('async') === 'true') return true;
  const raw = req.headers?.prefer;
  const text = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
  return text.split(',').some((part) => part.split(';')[0]?.trim().toLowerCase() === 'respond-async');
}

/** Extracts a trimmed `Idempotency-Key` header value, or undefined when absent or blank. */
export function idempotencyKeyOf(req: { headers?: NodeJS.Dict<string | string[] | undefined> }): string | undefined {
  const raw = req.headers?.['idempotency-key'];
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return val || undefined;
}

/** Sends an RFC 9457 409 Conflict problem when an Idempotency-Key is reused with a different request payload. */
export function sendIdempotencyConflict(res: ServerResponse): void {
  sendProblem(res, 409, 'Idempotency-Key was already used with a different request payload', { code: 'idempotency_conflict' });
}

/** Replays a cached idempotent response with stored headers and `Idempotency-Replayed: true`. */
export function replayIdempotent(
  res: ServerResponse,
  cached: CachedIdempotentResponse,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
): void {
  if (cached.headers) {
    for (const [name, value] of Object.entries(cached.headers)) res.setHeader(name, value);
  }
  res.setHeader('idempotency-replayed', 'true');
  sendJson(res, cached.status, cached.body);
}

/** Bounded in-memory TTL cache keyed by (scope, idempotencyKey) hashing normalized request bodies with SHA-256. */
export class IdempotencyCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: IdempotencyCacheOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.ttlMs = Math.max(1, opts.ttlMs ?? DEFAULT_TTL_MS);
    this.now = opts.now ?? Date.now;
  }

  private cacheKey(scope: string, key: string): string {
    return `${scope}\0${key}`;
  }

  private evictExpired(nowMs: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) this.entries.delete(k);
    }
  }

  /** Looks up `(scope, key)` against the canonical SHA-256 hash of `body`. */
  lookup(scope: string, key: string, body: unknown): IdempotencyLookup {
    const bodyHash = canonicalHash(body, 'hex');
    const composite = this.cacheKey(scope, key);
    const entry = this.entries.get(composite);
    if (!entry) return { status: 'miss', bodyHash };
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(composite);
      return { status: 'miss', bodyHash };
    }
    if (entry.bodyHash !== bodyHash) return { status: 'conflict' };
    return {
      status: 'replay',
      response: {
        status: entry.response.status,
        ...(entry.response.headers && { headers: { ...entry.response.headers } }),
        body: structuredClone(entry.response.body),
      },
    };
  }

  /** Stores a response for `(scope, key)` and `bodyHash`, evicting expired or oldest entries when at capacity. */
  store(scope: string, key: string, bodyHash: string, response: CachedIdempotentResponse): void {
    const nowMs = this.now();
    const composite = this.cacheKey(scope, key);
    this.entries.delete(composite);
    if (this.entries.size >= this.maxEntries) {
      this.evictExpired(nowMs);
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(composite, {
      bodyHash,
      expiresAt: nowMs + this.ttlMs,
      response: {
        status: response.status,
        ...(response.headers && { headers: { ...response.headers } }),
        body: structuredClone(response.body),
      },
    });
  }
}
