import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IdempotencyCache, idempotencyKeyOf, ifMatchFails, inProcessFetch, replayIdempotent, sendIdempotencyConflict, serviceHttp, wantsAsync, weakEtag } from '../src/index.ts';
import { createFakeClock } from '../src/testing.ts';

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
  for (const [header, current, expected] of [
    [undefined, etag, false], ['*', etag, false], [etag, etag, false], [strong, etag, false], [etag, strong, false],
    [`W/"other", ${etag}`, etag, false], [`"a,b", ${strong}`, etag, false], [[`W/"other"`, etag], etag, false],
    ['', etag, true], ['   ', etag, true], ['W/"wrong"', etag, true], [`w/${strong}`, etag, true], ['not-quoted', etag, true],
  ] as const) {
    assert.equal(ifMatchFails(header as string | string[] | undefined, current), expected);
  }
});

test('IdempotencyCache replays identical normalized payloads, flags conflicts, expires on TTL, and enforces maxEntries', () => {
  const clock = createFakeClock(1_000);
  const cache = new IdempotencyCache({ maxEntries: 2, ttlMs: 5_000, now: clock.now });

  const miss = cache.lookup('POST /rotate', 'k1', { b: 2, a: 1 });
  assert.equal(miss.status, 'miss');
  cache.store('POST /rotate', 'k1', miss.bodyHash, { status: 200, headers: { location: '/op/1' }, body: { ok: true, count: 1 } });

  // Same key + same normalized body (different key order) replays a cloned copy.
  const hit = cache.lookup('POST /rotate', 'k1', { a: 1, b: 2 });
  assert.equal(hit.status, 'replay');
  assert.deepEqual([hit.response.status, hit.response.headers, hit.response.body], [200, { location: '/op/1' }, { ok: true, count: 1 }]);
  (hit.response.body as { count: number }).count = 999;
  const hit2 = cache.lookup('POST /rotate', 'k1', { a: 1, b: 2 });
  assert.equal(hit2.status, 'replay');
  assert.deepEqual(hit2.response.body, { ok: true, count: 1 });

  assert.equal(cache.lookup('POST /rotate', 'k1', { a: 1, b: 3 }).status, 'conflict');
  assert.equal(cache.lookup('POST /other', 'k1', { a: 1, b: 3 }).status, 'miss');

  for (const [k, body, id] of [['k2', { x: 1 }, 2], ['k3', { x: 2 }, 3]] as const) {
    const m = cache.lookup('POST /rotate', k, body);
    assert.equal(m.status, 'miss');
    cache.store('POST /rotate', k, m.bodyHash, { status: 201, body: { id } });
  }
  assert.equal(cache.lookup('POST /rotate', 'k1', { a: 1, b: 2 }).status, 'miss', 'oldest entry evicted');
  assert.equal(cache.lookup('POST /rotate', 'k2', { x: 1 }).status, 'replay');
  assert.equal(cache.lookup('POST /rotate', 'k3', { x: 2 }).status, 'replay');

  clock.advance(5_000);
  assert.equal(cache.lookup('POST /rotate', 'k2', { x: 1 }).status, 'miss');
  assert.equal(cache.lookup('POST /rotate', 'k3', { x: 2 }).status, 'miss');
});

test('idempotencyKeyOf, replayIdempotent, and sendIdempotencyConflict wire HTTP headers and RFC 9457 conflict body', async () => {
  assert.deepEqual([
    idempotencyKeyOf({ headers: { 'idempotency-key': '  abc-123  ' } }),
    idempotencyKeyOf({ headers: { 'idempotency-key': '   ' } }),
    idempotencyKeyOf({ headers: {} }),
  ], ['abc-123', undefined, undefined]);

  const http = serviceHttp();
  const fetchApi = inProcessFetch((req, res) => {
    if (req.url === '/replay') { replayIdempotent(res, { status: 202, headers: { location: '/ops/1', 'retry-after': '2' }, body: { id: '1' } }, http.send); return; }
    sendIdempotencyConflict(res);
  });

  const r1 = await fetchApi('http://x/replay');
  assert.deepEqual([r1.status, r1.headers.get('idempotency-replayed'), r1.headers.get('location'), r1.headers.get('retry-after')], [202, 'true', '/ops/1', '2']);
  assert.deepEqual(await r1.json(), { id: '1' });

  const r2 = await fetchApi('http://x/conflict');
  assert.deepEqual([r2.status, r2.headers.get('content-type')], [409, 'application/problem+json']);
  const problem = (await r2.json()) as { status: number; code: string; detail: string };
  assert.deepEqual([problem.status, problem.code], [409, 'idempotency_conflict']);
  assert.match(problem.detail, /Idempotency-Key/);

  assert.deepEqual([
    wantsAsync({ headers: {} }, new URL('http://x/op?async=true')),
    wantsAsync({ headers: { prefer: 'handling=lenient, respond-async; wait=5' } }, new URL('http://x/op')),
    wantsAsync({ headers: { prefer: 'return=minimal' } }, new URL('http://x/op')),
  ], [true, true, false]);
});
