import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { badRequest, conflict, replayIdempotent } from '@quack/sdk';
import { send } from './app-validation.ts';
import type { EvalStore } from './store.ts';

const MAX_KEY_LEN = 255;
export type IdempotentReply = { status: number; body: unknown; headers?: Record<string, string> };

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  const src = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(src).sort().filter((k) => src[k] !== undefined).map((k) => [k, canonicalize(src[k])]));
}

const hashRequest = (payload: unknown) => createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex');

function parseIdempotencyKey(req: IncomingMessage): string | undefined {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return undefined;
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (!val || val.length > MAX_KEY_LEN) throw badRequest(`Idempotency-Key must be a non-empty string up to ${MAX_KEY_LEN} characters`);
  return val;
}

function sendFresh(res: ServerResponse, reply: IdempotentReply): void {
  if (reply.headers) for (const [k, v] of Object.entries(reply.headers)) res.setHeader(k, v);
  send(res, reply.status, reply.body);
}

/** Guards mutating endpoints with persistent SQLite `Idempotency-Key` replay, in-flight dedupe, and 409 mismatch rejection. */
export function createIdempotencyGuard(store: EvalStore) {
  const inFlight = new Map<string, { hash: string; promise: Promise<IdempotentReply> }>();

  async function run(
    req: IncomingMessage, res: ServerResponse, scope: string, fingerprint: unknown,
    execute: () => Promise<IdempotentReply> | IdempotentReply,
  ): Promise<void> {
    const key = parseIdempotencyKey(req);
    if (!key) return sendFresh(res, await execute());
    const requestHash = hashRequest(fingerprint);
    const saved = store.getIdempotency(scope, key);
    if (saved) {
      if (saved.requestHash !== requestHash) throw conflict('Idempotency-Key was already used with a different request payload');
      return replayIdempotent(res, saved, send);
    }
    const flightKey = `${scope}\0${key}`;
    const pending = inFlight.get(flightKey);
    if (pending) {
      if (pending.hash !== requestHash) throw conflict('Idempotency-Key was already used with a different request payload');
      return replayIdempotent(res, await pending.promise, send);
    }
    const promise = Promise.resolve().then(execute);
    inFlight.set(flightKey, { hash: requestHash, promise });
    try {
      const reply = await promise;
      store.saveIdempotency({ scope, key, requestHash, status: reply.status, headers: reply.headers ?? {}, body: reply.body });
      sendFresh(res, reply);
    } finally {
      inFlight.delete(flightKey);
    }
  }

  return { run };
}
