import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { defineDoc, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { artifactsExtension, attachVerdict, seal, type ArtifactKind } from '@quack/sdk';
import { defineWorkflow, runWorkflow, workflowExtension } from '@quack/workflows';
import { openSession } from '@quack/session';
import { asJudged, langfuse, readSession } from '../src/index.ts';

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const note: ArtifactKind = { kind: 'test.note', path: 'artifacts/note.md' };
const World = defineDoc<{ seen: string | null }>({ kind: 'acme.world', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ seen: null }), checkpointWhen: () => false });
const submit = defineTool({
  name: 'submit_note',
  description: 'Seal and score the note',
  parameters: obj({}, { open: true }),
  replay: 'safe',
  execute: async (_args, api, ctx) => {
    await api.commit(async (tx) => { (await tx.doc(World, api.conversationId)).seen = 'pr head abc'; }, ctx);
    const { artifact: sealed } = await seal(api, note, ctx);
    await attachVerdict(api, note.kind, sealed.version, { score: 0.9, passed: true, limitReached: false }, ctx);
    return { output: [{ type: 'text', text: `sealed v${sealed.version}` }] };
  },
});

async function recordedSession(notes = ['v1 note']) {
  const dir = await mkdtemp(join(tmpdir(), 'quack-eval-test-'));
  dirs.push(dir);
  const faux = fauxProvider({ models: [{ id: 'w' }] });
  faux.setResponses([
    ...notes.flatMap((content) => [
      fauxAssistantMessage(fauxToolCall('write', { path: 'artifacts/note.md', content }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('submit_note', {}), { stopReason: 'toolUse' }),
    ]),
    fauxAssistantMessage('Noted.'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const extensions = [CodingTools, artifactsExtension([note]), defineExtension({ name: 'notes', tools: [submit] })];
  const session = await openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions } });
  await session.submit('Write the note.', 'r-1', true);
  await session.close();
  return dir;
}

test('a recorded session reads back without resuming it, with workspace reads confined to the workspace', async () => {
  const dir = await recordedSession();
  const record = await readSession(dir);
  assert.deepEqual(record.inputs, ['Write the note.']);
  assert.equal(await record.readFile!('artifacts/note.md'), 'v1 note', 'workspace files read by their workspace path');
  await writeFile(join(dir, 'outside.txt'), 'secret');
  await symlink(join(dir, 'outside.txt'), join(dir, 'workspace', 'link.txt'));
  assert.deepEqual([await record.readFile!('../outside.txt'), await record.readFile!('link.txt'), await record.readFile!('nope.md')], [undefined, undefined, undefined], 'nothing outside the workspace is read');
  assert.deepEqual(record.outcome, { status: 'done', answer: 'Noted.' });
  assert.equal(record.turns, 3);
  assert.deepEqual(record.artifacts['test.note'].map((v) => [v.version, v.content, v.verdict]), [[1, 'v1 note', { score: 0.9, passed: true, limitReached: false }]]);
  assert.deepEqual(record.docs['acme.world'], { seen: 'pr head abc' });
});

test('readSession rolls up turns and token usage from subagent conversations while keeping inputs and outcome root-only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-eval-sub-'));
  dirs.push(dir);
  const spawnSub = defineTool({
    name: 'spawn_sub',
    description: 'Create a child conversation with assistant usage',
    parameters: obj({}, { open: true }),
    replay: 'safe',
    execute: async (_args, api, ctx) => {
      await api.commit(async (tx) => {
        const sub = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
        await tx.appendEntry(sub.id, { kind: 'pi.user', model: [{ role: 'user', content: 'sub prompt', timestamp: 0 }] });
        await tx.appendEntry(sub.id, { kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'sub done' }], usage: { input: 500, output: 200, cacheRead: 1000, cacheWrite: 0, totalTokens: 1700, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, api: 'openai-completions', provider: 'faux', model: 'w', stopReason: 'stop', timestamp: 0 }] });
      }, ctx);
      return { output: [{ type: 'text', text: 'sub ok' }] };
    },
  });
  const faux = fauxProvider({ models: [{ id: 'w' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('spawn_sub', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Root answer.'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'sub', tools: [spawnSub] })] } });
  await session.submit('Main task.', 'r-sub', true);
  await session.close();

  const record = await readSession(dir);
  assert.deepEqual(record.inputs, ['Main task.']);
  assert.deepEqual(record.outcome, { status: 'done', answer: 'Root answer.' });
  assert.equal(record.turns, 3, '2 root turns + 1 subagent turn');
  assert.ok(record.usage.input >= 500 && record.usage.output >= 200 && record.usage.cacheRead >= 1000, 'subagent usage rolled into session totals');
});

test('readSession rolls up turns and token usage from workflow steps when no pi.assistant entries exist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-eval-wf-'));
  dirs.push(dir);
  const flow = defineWorkflow({
    name: 'sleeper-like',
    steps: [
      { name: 'decide', kind: 'model', schema: obj({ pick: { type: 'string' } as never }, { open: true }), prompt: () => 'pick' },
      { name: 'extra', kind: 'code', run: async (c) => { await c.report({ turns: 1, usage: { input: 500, output: 100, cacheRead: 2400, cacheWrite: 60 } }); return 'ok'; } },
    ],
  });
  const faux = fauxProvider({ models: [{ id: 'w' }] });
  faux.setResponses([fauxAssistantMessage('{"pick":"alpha"}')]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [workflowExtension([flow])] } });
  const outcome = await runWorkflow(session.harness, session.root, flow, 'run lineup');
  assert.equal(outcome.status, 'completed');
  await session.close();

  const record = await readSession(dir);
  assert.equal(record.turns, 2, 'model step turn + reported code step turn counted');
  assert.ok(record.usage.input > 500, 'includes both model step and reported input tokens');
  assert.ok(record.usage.output > 100, 'includes both model step and reported output tokens');
  assert.equal(record.usage.cacheRead, 2400);
  assert.equal(record.usage.cacheWrite, 60);
});

test('a judged version reads a clone\'s files as its commit held them at the seal, by the clone\'s reflog; untracked files read from disk', async () => {
  const dir = await recordedSession();
  const clone = join(dir, 'workspace', 'repo');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: clone, env, encoding: 'utf8' }).trim();
  await mkdir(join(clone, 'src'), { recursive: true });
  git('init', '-q');
  await writeFile(join(clone, 'src/a.ts'), 'then\n');
  await writeFile(join(clone, 'src/gone.ts'), 'removed later\n');
  git('add', '.');
  git('commit', '-qm', 'then');
  const then = git('rev-parse', 'HEAD');
  await writeFile(join(clone, 'src/a.ts'), 'now\n');
  git('rm', '-q', 'src/gone.ts');
  git('commit', '-qam', 'now');
  const now = git('rev-parse', 'HEAD');
  await writeFile(join(clone, 'untracked.txt'), 'on disk\n');
  // The reflog says when HEAD moved: to `then` before the note sealed, to `now` after.
  const record = await readSession(dir);
  const sealedAt = record.artifacts['test.note'][0].sealedAt;
  const at = (ms: number) => `${Math.floor(ms / 1000)} +0000`;
  await writeFile(join(clone, '.git/logs/HEAD'), `${'0'.repeat(40)} ${then} t <t@t> ${at(sealedAt - 60_000)}\tclone\n${then} ${now} t <t@t> ${at(sealedAt + 60_000)}\tpull\n`);
  const judged = asJudged(record, 'test.note');
  assert.deepEqual(await Promise.all(['repo/src/a.ts', 'repo/src/gone.ts', 'repo/untracked.txt', 'repo/src/../src/a.ts'].map((p) => judged.readFile!(p))), ['then\n', 'removed later\n', 'on disk\n', 'then\n']);
  assert.equal(await record.readFile!('repo/src/a.ts'), 'now\n', 'the whole session reads the workspace as it is');
  assert.equal(await judged.readFile!('../repo/src/a.ts'), undefined, 'nothing outside the workspace');
});

async function fakeLangfuse(t: TestContext, answer: (method: string, path: string) => [number, unknown] | undefined = () => undefined) {
  const calls: Array<{ method: string; path: string; auth: string | undefined; body: unknown }> = [];
  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const c of req) raw += c;
      calls.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
      const [status, body] = answer(req.method!, req.url!) ?? [200, {}];
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    })();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return { calls, client: langfuse({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, publicKey: 'pk', secretKey: 'sk' }) };
}

test('datasets are created once, items upsert, and every page of items is read', async (t) => {
  const { calls, client } = await fakeLangfuse(t, (method, path) => {
    if (method === 'GET' && path.startsWith('/api/public/v2/datasets/')) return [404, {}];
    if (path.includes('page=1')) return [200, { data: [{ id: 'a', input: 1 }], meta: { totalPages: 2 } }];
    if (path.includes('page=2')) return [200, { data: [{ id: 'b', input: 2 }], meta: { totalPages: 2 } }];
  });
  await client.ensureDataset('reviewer bench');
  await client.upsertItem('reviewer bench', { id: 'a', input: 1 });
  assert.deepEqual((await client.items('reviewer bench')).map((i) => i.id), ['a', 'b']);
  assert.deepEqual(calls.slice(0, 3).map((c) => `${c.method} ${c.path}`), ['GET /api/public/v2/datasets/reviewer%20bench', 'POST /api/public/v2/datasets', 'POST /api/public/dataset-items']);
  assert.equal(calls[0].auth, `Basic ${Buffer.from('pk:sk').toString('base64')}`);
  assert.deepEqual(calls[2].body, { datasetName: 'reviewer bench', id: 'a', input: 1 });
});

test('an ingestion that partly fails is an error, not a silent gap in the experiment', async (t) => {
  const { client } = await fakeLangfuse(t, (_m, path) => (path === '/api/public/ingestion' ? [207, { successes: [], errors: [{ id: 'x-passed', status: 400, message: 'bad body' }] }] : undefined));
  await assert.rejects(client.ingest([{ id: 'x-passed', type: 'score-create', body: { id: 'x-passed', traceId: 't', name: 'passed', value: 1 } }]), /langfuse ingest: 1 of 1 events failed; first x-passed: 400 bad body/);
});
