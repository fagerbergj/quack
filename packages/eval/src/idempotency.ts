import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BadRequest, Conflict, send } from './app-validation.ts';
import type { EvalStore } from './store.ts';

const MAX_KEY_LEN = 255;

export type IdempotentReply = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalize(v);
    }
    return out;
  }
  return value;
}

function hashRequest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex');
}

function parseIdempotencyKey(req: IncomingMessage): string | undefined {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return undefined;
  const val = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof val === 'string' ? val.trim() : '';
  if (!trimmed || trimmed.length > MAX_KEY_LEN) {
    throw new BadRequest(`Idempotency-Key must be a non-empty string up to ${MAX_KEY_LEN} characters`);
  }
  return trimmed;
}

function writeReply(res: ServerResponse, reply: IdempotentReply, replayed: boolean): void {
  if (reply.headers) {
    for (const [k, v] of Object.entries(reply.headers)) res.setHeader(k, v);
  }
  if (replayed) res.setHeader('idempotency-replayed', 'true');
  send(res, reply.status, reply.body);
}

/** Guards mutating endpoints with `Idempotency-Key` replay and 409 payload-mismatch rejection. */
export function createIdempotencyGuard(store: EvalStore) {
  const inFlight = new Map<string, { hash: string; promise: Promise<IdempotentReply> }>();

  async function run(
    req: IncomingMessage,
    res: ServerResponse,
    scope: string,
    fingerprint: unknown,
    execute: () => Promise<IdempotentReply> | IdempotentReply,
  ): Promise<void> {
    const key = parseIdempotencyKey(req);
    if (!key) {
      writeReply(res, await execute(), false);
      return;
    }
    const requestHash = hashRequest(fingerprint);
    const saved = store.getIdempotency(scope, key);
    if (saved) {
      if (saved.requestHash !== requestHash) throw new Conflict('Idempotency-Key was already used with a different request payload');
      writeReply(res, { status: saved.status, body: saved.body, headers: saved.headers }, true);
      return;
    }
    const flightKey = `${scope}\0${key}`;
    const pending = inFlight.get(flightKey);
    if (pending) {
      if (pending.hash !== requestHash) throw new Conflict('Idempotency-Key was already used with a different request payload');
      writeReply(res, await pending.promise, true);
      return;
    }
    const promise = Promise.resolve().then(execute);
    inFlight.set(flightKey, { hash: requestHash, promise });
    try {
      const reply = await promise;
      store.saveIdempotency({ scope, key, requestHash, status: reply.status, headers: reply.headers ?? {}, body: reply.body });
      writeReply(res, reply, false);
    } finally {
      inFlight.delete(flightKey);
    }
  }

  return { run };
}
