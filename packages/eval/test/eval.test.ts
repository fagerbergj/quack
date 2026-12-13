import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { defineDoc, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { artifactsExtension, attachVerdict, MODEL_RETRY, seal, type ArtifactKind, type EvalAdapter } from '@quack/sdk';
import { defineWorkflow, runWorkflow, workflowExtension } from '@quack/workflows';
import { openSession, outageRetry } from '@quack/session';
import { asJudged, itemFrom, langfuse, publish, readSession, replay, replayJudge, scoresOf, summarize, type ReplayResult, type SessionRecord } from '../src/index.ts';
import { REPLAY_OUTAGE_HOURS } from '../src/replay.ts';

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

test('a recorded session reads back without resuming it, and becomes a dataset item with its world pinned', async () => {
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

  const item = itemFrom(record, { agent: 'noter', served: new Set(['acme.world']), label: 'bad' });
  assert.deepEqual(item.input, { inputs: ['Write the note.'], pins: { 'acme.world': { seen: 'pr head abc' } }, asks: { answers: [], verdicts: [] } }, 'extension docs are pinned; pi and quack bookkeeping are not');
  assert.deepEqual((item.expectedOutput as { artifacts: Record<string, unknown> }).artifacts['test.note'], { version: 1, content: 'v1 note', score: 0.9, passed: true, limitReached: false });
  assert.equal((item.metadata as { label?: string }).label, 'bad');
  assert.equal(item.id, itemFrom(record, { agent: 'noter', served: new Set(['acme.world']) }).id, 'the id follows the inputs, so re-adding a session replaces its item');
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

test('a judge replay of an earlier version shows its adapter the session only up to that version, so equal content later is not mistaken for it', async () => {
  const dir = await recordedSession(['A', 'B', 'A']);
  const seen: number[][] = [];
  const rubric = { name: 'n', version: 1, threshold: 0.5, criteria: [{ id: 'c', checks: [{ id: 'k', label: 'k', weight: 'gate' as const, code: () => ({ met: 1 }) }] }] };
  const adapter: EvalAdapter = { kind: 'test.note', judge: { rubric, declaration: { scopes: {}, checks: {} }, inputs: async (s) => (seen.push(s.artifacts['test.note'].map((v) => v.version)), {}) } };
  const judge = fauxProvider({ provider: 'judge', models: [{ id: 'j' }] });
  const models = createModels();
  models.setProvider(judge.provider);
  const cases = [{ case: 'first', kind: 'test.note', session: dir, version: 1 }, { case: 'last', kind: 'test.note', session: dir }];
  await replayJudge({ cases, arms: [{ label: 'a', adapters: [adapter] }], repeat: 1, concurrency: 1, models, judgeModel: { provider: 'judge', modelId: 'j' } });
  // Cases are prepared concurrently, so the order they are seen in is not fixed.
  assert.deepEqual(seen.sort((a, b) => a.length - b.length), [[1], [1, 2, 3]]);
});

async function fakeLangfuse(answer: (method: string, path: string) => [number, unknown] | undefined = () => undefined) {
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
  after(() => server.close());
  return { calls, client: langfuse({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, publicKey: 'pk', secretKey: 'sk' }) };
}

test('datasets are created once, items upsert, and every page of items is read', async () => {
  const { calls, client } = await fakeLangfuse((method, path) => {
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

const result: ReplayResult = {
  item: { id: 'item-1', input: { inputs: ['x'], pins: {} } },
  seconds: 42,
  record: { inputs: ['x'], outcome: { status: 'done', answer: 'ok' }, turns: 7, usage: { input: 100, output: 20, cacheRead: 900 }, docs: {}, runs: [],
    artifacts: { 'github.review': [{ kind: 'github.review', version: 1, hash: 'h', content: 'v1', sealedAt: 0, verdict: { score: 0.6, passed: false } }, { kind: 'github.review', version: 2, hash: 'h2', content: 'v2', sealedAt: 0, verdict: { score: 0.95, passed: true } }] } },
  captured: [{ event: 'APPROVE' }],
  codeScores: {},
  asks: [],
  stopped: false,
};

test('a replay is published as a trace with its scores and linked into the run', async () => {
  const { calls, client } = await fakeLangfuse();
  const scores = await publish(client, 'candidate-a', result);
  assert.deepEqual(scores, { checker_score: 0.95, passed: 1, revisions: 2, turns: 7, seconds: 42, input_tokens: 1000, output_tokens: 20, delivered: 1, answered: 1 });
  const [otel, ingest, link] = calls;
  assert.equal(otel.path, '/api/public/otel/v1/traces', 'the trace goes over OpenTelemetry, the only trace path Langfuse v4 events_only accepts');
  type OtelBody = { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string; attributes: Array<{ key: string; value: { stringValue: string } }> }> }> }> };
  const span = (otel.body as OtelBody).resourceSpans[0].scopeSpans[0].spans[0];
  assert.match(span.traceId, /^[0-9a-f]{32}$/);
  const attrs = Object.fromEntries(span.attributes.map((a) => [a.key, a.value.stringValue]));
  assert.equal(attrs['langfuse.trace.name'], 'eval candidate-a');
  assert.deepEqual(JSON.parse(attrs['langfuse.observation.input']), { inputs: ['x'], pins: {} }, 'the item is the input');
  assert.equal(JSON.parse(attrs['langfuse.observation.output']).artifacts['github.review'], 'v2', 'the final version is the output');
  type IngestBody = { batch: Array<{ type: string; body: { name: string; value: number; traceId: string } }> };
  const batch = (ingest.body as IngestBody).batch;
  assert.equal(batch.some((e) => e.type === 'trace-create'), false);
  assert.deepEqual(batch.map((e) => [e.body.name, e.body.value, e.body.traceId === span.traceId]).slice(0, 2), [['checker_score', 0.95, true], ['passed', 1, true]]);
  assert.deepEqual(link.body, { runName: 'candidate-a', datasetItemId: 'item-1', traceId: span.traceId });
});

test('an ingestion that partly fails is an error, not a silent gap in the experiment', async () => {
  const { client } = await fakeLangfuse((_m, path) => (path === '/api/public/ingestion' ? [207, { successes: [], errors: [{ id: 'x-passed', status: 400, message: 'bad body' }] }] : undefined));
  await assert.rejects(publish(client, 'run', result), /langfuse ingest: 1 of 9 events failed; first x-passed: 400 bad body/);
});

test('a runtime that exits at startup ends the replay at once with its error, not at the deadline', async () => {
  const r = await replay({ id: 'x', input: { inputs: ['go'], pins: {} } }, { deployment: '/nonexistent/deployment.json', agent: '/nonexistent/agent.json' }, []);
  assert.match(r.error ?? '', /^runtime exited with 1: .*nonexistent\/deployment\.json/);
  assert.deepEqual(r.record.outcome, { status: 'pending' });
});

test('a runtime killed by a signal also ends the replay at once', async () => {
  const r = await replay({ id: 'x', input: { inputs: ['go'], pins: {} } }, { deployment: '/dev/null', agent: '/dev/null', env: { NODE_OPTIONS: '--import=data:text/javascript,process.kill(process.pid,9)' } }, []);
  assert.match(r.error ?? '', /^runtime exited with SIGKILL/);
  assert.deepEqual(r.record.outcome, { status: 'pending' });
});

test('every replay spawns its runtime with a session key of its own: the item id plus a per-run suffix', async () => {
  const report = 'process.stderr.write(`Error: key ${process.env.QUACK_SESSION_KEY}\\n`);process.exit(1)';
  const r = await replay({ id: 'x', input: { inputs: ['go'], pins: {} } }, { deployment: '/dev/null', agent: '/dev/null', env: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(report)}` } }, []);
  assert.match(r.error ?? '', /key eval:x:[0-9a-f]{8}$/);
});

test('every replay spawns its runtime with a short model outage window, so a dead model fails the item instead of parking for hours', async () => {
  const report = 'process.stderr.write(`Error: window ${process.env.QUACK_MODEL_OUTAGE_HOURS}\\n`);process.exit(1)';
  const r = await replay({ id: 'x', input: { inputs: ['go'], pins: {} } }, { deployment: '/dev/null', agent: '/dev/null', env: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(report)}` } }, []);
  assert.match(r.error ?? '', new RegExp(`window ${REPLAY_OUTAGE_HOURS}$`));
  assert.ok(outageRetry(REPLAY_OUTAGE_HOURS).maxRetries <= MODEL_RETRY.maxRetries);
});

test('a labelled case scores whether the replay blocked it, so a passing review that misses a known defect still counts as a miss', () => {
  const withLabel = (label: string, content: string): ReplayResult => ({ ...result, item: { ...result.item, metadata: { label } }, record: { ...result.record, artifacts: { 'github.review': [{ ...result.record.artifacts['github.review'][1], content }] } } });
  const blocks = (f: Record<string, string>) => f['github.review'].includes('request_changes');
  assert.equal(scoresOf(withLabel('bad', 'request_changes'), blocks).caught, 1);
  assert.equal(scoresOf(withLabel('bad', 'approve'), blocks).caught, 0);
  assert.equal(scoresOf(withLabel('good', 'request_changes'), blocks).false_block, 1);
  assert.equal(scoresOf(withLabel('good', 'approve'), blocks).false_block, 0);
  assert.equal('caught' in scoresOf(result, blocks), false, 'an unlabelled case has no catch score');
});

test('a run summary counts catches and false blocks only over the cases labelled for them', () => {
  const rows: Record<string, number>[] = [
    { caught: 1, passed: 1, turns: 10, seconds: 100, input_tokens: 5 },
    { caught: 0, passed: 1, turns: 30, seconds: 300, input_tokens: 9 },
    { false_block: 1, passed: 0, turns: 20, seconds: 200, input_tokens: 7 },
    { passed: 1, turns: 40, seconds: 400, input_tokens: 1 },
  ];
  assert.equal(summarize(rows), 'caught 1/2 bad, false blocks 1/1 good, passed 3/4, median turns 30, median seconds 300, median input_tokens 7');
});

test('a researcher session becomes an item that replays against the live web, because no service can serve its recorded fetches', async () => {
  const sources = { sources: [{ id: 's1', url: 'https://example.com/a', fetchedAt: 5, hash: 'h1', chars: 40 }] };
  const record = { inputs: ['What is X?'], outcome: { status: 'pending' }, turns: 1, usage: { input: 0, output: 0, cacheRead: 0 }, artifacts: {}, docs: { 'research.sources': sources, 'quack.workflow': {} }, runs: [] } as SessionRecord;
  const item = itemFrom(record, { agent: 'researcher', served: new Set(['github.pr']) });
  assert.deepEqual(item.input, { inputs: ['What is X?'], pins: {}, asks: { answers: [], verdicts: [] } });
  assert.deepEqual((item.metadata as { unpinned?: string[] }).unpinned, ['research.sources'], 'the item says plainly what a replay reads live');
  // The replay gets as far as starting a runtime (which exits on this stub) rather than refusing the item.
  const stub = encodeURIComponent('process.stderr.write("Error: started\\n");process.exit(1)');
  const r = await replay(item, { deployment: '/dev/null', agent: '/dev/null', env: { NODE_OPTIONS: `--import=data:text/javascript,${stub}` } }, []);
  assert.match(r.error ?? '', /runtime exited with 1: Error: started/);
});
