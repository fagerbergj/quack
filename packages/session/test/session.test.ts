import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { createJsonClient, tempDirs } from '@quack/sdk/testing';
import { fauxSession, serveSession } from './helpers.ts';

const dirs = tempDirs();
const dir = dirs.make('quack-session-');
const clockDir = dirs.make('quack-clock-');
after(() => dirs.cleanup());

async function serve(session: Awaited<ReturnType<typeof fauxSession>>['session']) {
  const srv = await serveSession(session);
  const client = createJsonClient(srv.base);
  const post = async (body: unknown) => {
    const r = await client.post<Record<string, unknown>>('/invocations', body);
    return { status: r.status, body: r.json };
  };
  return { base: srv.base, post, stop: srv.stop };
}

test('answers over the container contract and survives a restart', async () => {
  const { session: first } = await fauxSession({ dir, responses: [fauxAssistantMessage('Paris')] });
  const http = await serve(first);

  const ping = await fetch(`${http.base}/ping`).then((r) => r.json());
  assert.deepEqual(ping, { status: 'Healthy', pid: process.pid, waitingOnHuman: false, wake: {} });

  const answered = await http.post({ input: 'Capital of France?', requestId: 'q-1', wait: true });
  assert.equal(answered.status, 200);
  assert.equal(answered.body.status, 'done');
  assert.equal(answered.body.answer, 'Paris');

  const titled = await http.post({ input: 'next', title: 'Fix the cache', requestId: 'q-2', wait: true });
  assert.equal(titled.status, 200);
  await http.post({ input: 'again', title: 'Later name', requestId: 'q-3', wait: true });
  assert.equal(await readFile(join(dir, 'title'), 'utf8'), 'Fix the cache');
  assert.equal((await http.post({ input: 'x', title: 7 })).status, 400);

  // Meta rides beside the input; a record with the same id replaces the earlier one.
  await http.post({ input: 'm1', meta: { id: 'a', files: [] }, requestId: 'q-4', wait: true });
  await http.post({ input: 'm2', meta: { id: 'b' }, requestId: 'q-5', wait: true });
  await http.post({ input: 'm3', meta: { id: 'a', files: [1] }, requestId: 'q-6', wait: true });
  assert.deepEqual(await fetch(`${http.base}/meta`).then((r) => r.json()), { meta: [{ id: 'b' }, { id: 'a', files: [1] }] });
  assert.equal((await http.post({ input: 'x', meta: { files: [] } })).status, 400);

  // Meta never gates a run: a corrupt meta.json, then a write that fails, both still submit.
  await writeFile(join(dir, 'meta.json'), '[{"id": "a", ');
  assert.equal((await http.post({ input: 'm4', meta: { id: 'c' }, requestId: 'q-7', wait: true })).status, 200);
  assert.deepEqual(await fetch(`${http.base}/meta`).then((r) => r.json()), { meta: [{ id: 'c' }] });
  await mkdir(join(dir, 'meta.json.tmp'));
  assert.equal((await http.post({ input: 'm5', meta: { id: 'd' }, requestId: 'q-8', wait: true })).status, 200);
  await rm(join(dir, 'meta.json.tmp'), { recursive: true });

  const rejected = await http.post({ input: '' });
  assert.equal(rejected.status, 400);

  await http.stop();
  await first.close();

  // A new process on the same storage keeps the transcript and dedupes a retried request id.
  const { session: second } = await fauxSession({ dir });
  const retried = await second.submit('Capital of France?', 'q-1', true);
  assert.equal(retried.submissionId, answered.body.submissionId);
  assert.equal(retried.status, 'done');
  await second.close();
});

test('every run sees the date in the deployment zone, and a run resumed on a later day sees that day', async () => {
  const seen: string[] = [];
  const open = (now: string) => fauxSession({
    dir: clockDir,
    responses: [(ctx) => (seen.push(JSON.stringify(ctx.messages)), fauxAssistantMessage('ok'))],
    timeZone: 'Asia/Tokyo',
    now: () => new Date(now),
  }).then((r) => r.session);
  const first = await open('2026-11-01T20:00:00Z');
  await first.submit('hi', 'd-1', true);
  await first.close();
  const second = await open('2026-11-03T01:00:00Z');
  await second.submit('again', 'd-2', true);
  await second.close();
  assert.match(seen[0], /Today is Monday, 2026-11-02 \(Asia\/Tokyo\)\./);
  assert.match(seen[1], /Today is Tuesday, 2026-11-03 \(Asia\/Tokyo\)\./);
});

test('meta records arriving together all land, one per id, and leave no temp files', async () => {
  const own = dirs.make('quack-meta-');
  const { session } = await fauxSession({ dir: own });
  await Promise.all(['files', 'checks', 'files', 'labels'].map((id, i) => session.recordMeta({ id, n: i })));
  assert.deepEqual([...(await session.meta()) as Array<{ id: string; n: number }>].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((r) => [r.id, r.n]), [['checks', 1], ['files', 2], ['labels', 3]]);
  assert.deepEqual((await readdir(own)).filter((f) => f.startsWith('meta')), ['meta.json']);
  await session.close();
});
