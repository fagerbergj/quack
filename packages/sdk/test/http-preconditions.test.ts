import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  IdempotencyCache,
  idempotencyKeyOf,
  ifMatchFails,
  inProcessFetch,
  replayIdempotent,
  sendIdempotencyConflict,
  serviceHttp,
  wantsAsync,
  weakEtag,
} from '../src/index.ts';

test('weakEtag produces canonical RFC 9110 weak ETags independent of object key order', () => {
  const a = weakEtag({ b: 2, a: 1, nested: { y: true, x: [1, 2], omitted: undefined } });
  const b = weakEtag({ a: 1, b: 2, nested: { x: [1, 2], y: true } });
  const c = weakEtag({ a: 1, b: 2, nested: { x: [2, 1], y: true } });
  assert.match(a, /^W\/"[A-Za-z0-9_-]{24}"$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('ifMatchFails enforces RFC 9110 weak comparison while allowing absent headers', () => {
  const etag = weakEtag({ version: 1 });
  const strong = etag.slice(2);

  assert.equal(ifMatchFails(undefined, etag), false, 'absent If-Match stays backwards-compatible');
  assert.equal(ifMatchFails('*', etag), false);
  assert.equal(ifMatchFails(etag, etag), false);
  assert.equal(ifMatchFails(strong, etag), false, 'weak comparison matches strong variant');
  assert.equal(ifMatchFails(etag, strong), false);
  assert.equal(ifMatchFails(`W/"other", ${etag}`, etag), false);
  assert.equal(ifMatchFails(`"a,b", ${strong}`, etag), false, 'commas inside quotes do not break parsing');
  assert.equal(ifMatchFails([`W/"other"`, etag], etag), false);

  assert.equal(ifMatchFails('', etag), true);
  assert.equal(ifMatchFails('   ', etag), true);
  assert.equal(ifMatchFails('W/"wrong"', etag), true);
  assert.equal(ifMatchFails(`w/${strong}`, etag), true, 'lowercase weak indicator is invalid per RFC 9110');
  assert.equal(ifMatchFails('not-quoted', etag), true);
});

test('IdempotencyCache replays identical normalized payloads, flags conflicts, expires on TTL, and enforces maxEntries', () => {
  let clock = 1_000;
  const cache = new IdempotencyCache({ maxEntries: 2, ttlMs: 5_000, now: () => clock });

  const miss = cache.lookup('POST /rotate', 'k1', { b: 2, a: 1 });
  assert.equal(miss.status, 'miss');
  cache.store('POST /rotate', 'k1', miss.bodyHash, {
    status: 200,
    headers: { location: '/op/1' },
    body: { ok: true, count: 1 },
  });

  // Same key + same normalized body (different key order) replays a cloned copy.
  const hit = cache.lookup('POST /rotate', 'k1', { a: 1, b: 2 });
  assert.equal(hit.status, 'replay');
  assert.equal(hit.response.status, 200);
  assert.deepEqual(hit.response.headers, { location: '/op/1' });
  assert.deepEqual(hit.response.body, { ok: true, count: 1 });
  (hit.response.body as { count: number }).count = 999;
  const hit2 = cache.lookup('POST /rotate', 'k1', { a: 1, b: 2 });
  assert.equal(hit2.status, 'replay');
  assert.deepEqual(hit2.response.body, { ok: true, count: 1 });

  // Same key + different body conflicts; different scope is isolated.
  assert.equal(cache.lookup('POST /rotate', 'k1', { a: 1, b: 3 }).status, 'conflict');
  assert.equal(cache.lookup('POST /other', 'k1', { a: 1, b: 3 }).status, 'miss');

  // Capacity bound evicts oldest live entry.
  const m2 = cache.lookup('POST /rotate', 'k2', { x: 1 });
  assert.equal(m2.status, 'miss');
  cache.store('POST /rotate', 'k2', m2.bodyHash, { status: 201, body: { id: 2 } });

  const m3 = cache.lookup('POST /rotate', 'k3', { x: 2 });
  assert.equal(m3.status, 'miss');
  cache.store('POST /rotate', 'k3', m3.bodyHash, { status: 201, body: { id: 3 } });

  assert.equal(cache.lookup('POST /rotate', 'k1', { a: 1, b: 2 }).status, 'miss', 'oldest entry evicted');
  assert.equal(cache.lookup('POST /rotate', 'k2', { x: 1 }).status, 'replay');
  assert.equal(cache.lookup('POST /rotate', 'k3', { x: 2 }).status, 'replay');

  // TTL expiry evicts stale entries.
  clock += 5_000;
  assert.equal(cache.lookup('POST /rotate', 'k2', { x: 1 }).status, 'miss');
  assert.equal(cache.lookup('POST /rotate', 'k3', { x: 2 }).status, 'miss');
});

test('idempotencyKeyOf, replayIdempotent, and sendIdempotencyConflict wire HTTP headers and RFC 9457 conflict body', async () => {
  assert.equal(idempotencyKeyOf({ headers: { 'idempotency-key': '  abc-123  ' } }), 'abc-123');
  assert.equal(idempotencyKeyOf({ headers: { 'idempotency-key': '   ' } }), undefined);
  assert.equal(idempotencyKeyOf({ headers: {} }), undefined);

  const http = serviceHttp();
  const fetchApi = inProcessFetch((req, res) => {
    if (req.url === '/replay') {
      replayIdempotent(res, { status: 202, headers: { location: '/ops/1', 'retry-after': '2' }, body: { id: '1' } }, http.send);
      return;
    }
    sendIdempotencyConflict(res);
  });

  const r1 = await fetchApi('http://x/replay');
  assert.equal(r1.status, 202);
  assert.equal(r1.headers.get('idempotency-replayed'), 'true');
  assert.equal(r1.headers.get('location'), '/ops/1');
  assert.equal(r1.headers.get('retry-after'), '2');
  assert.deepEqual(await r1.json(), { id: '1' });

  const r2 = await fetchApi('http://x/conflict');
  assert.equal(r2.status, 409);
  assert.equal(r2.headers.get('content-type'), 'application/problem+json');
  const problem = (await r2.json()) as { status: number; code: string; detail: string };
  assert.equal(problem.status, 409);
  assert.equal(problem.code, 'idempotency_conflict');
  assert.match(problem.detail, /Idempotency-Key/);

  assert.equal(wantsAsync({ headers: {} }, new URL('http://x/op?async=true')), true);
  assert.equal(wantsAsync({ headers: { prefer: 'handling=lenient, respond-async; wait=5' } }, new URL('http://x/op')), true);
  assert.equal(wantsAsync({ headers: { prefer: 'return=minimal' } }, new URL('http://x/op')), false);
});
