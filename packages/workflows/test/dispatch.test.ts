import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { Artifacts, seal, type ArtifactKind, type DispatchingExtension } from '@quack/sdk';
import { createJsonClient, tempDirs } from '@quack/sdk/testing';
import { createSessionServer, openSession } from '@quack/session';
import { defineWorkflow, latestRun, outcomeOf, WorkflowDoc, workflowSessionExtensions } from '../src/index.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());
const tmp = () => dirs.make('quack-wf-');

const note: ArtifactKind = { kind: 'test.note', path: 'note.md' };

const echo = defineWorkflow({
  name: 'echo',
  steps: [{
    name: 'write', kind: 'code',
    run: async (c) => {
      if (c.input === 'bad') throw new Error('boom');
      await c.api.env!.writeFile('note.md', typeof c.input === 'string' ? c.input : JSON.stringify(c.input), ctx);
      await seal(c.api, note, ctx);
      return c.input;
    },
  }],
});

function open(dir: string, extensions: DispatchingExtension[], ...replies: (string | FauxResponseStep)[]) {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(replies.map((r) => (typeof r === 'string' ? fauxAssistantMessage(r) : r)));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions } });
}

type Open = Awaited<ReturnType<typeof open>>;
const bound = (dir: string) => open(dir, workflowSessionExtensions({ workflow: 'echo' }, { echo }));
const doc = async (s: Open) => (await s.harness.snapshot(WorkflowDoc, s.root.id, ctx))!;

async function serve(session: Open) {
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const client = createJsonClient(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  return {
    post: async (body: unknown) => (await client.post<Record<string, unknown>>('/invocations', body)).json,
    resume: () => client.post<{ submissionId: string }>('/resume'),
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('a bound agent runs its workflow on a submission and an unbound one still runs the loop', async () => {
  const b = await bound(tmp());
  const http = await serve(b);
  const ran = await http.post({ input: 'ducks', wait: true });
  assert.deepEqual([ran.status, ran.answer], ['done', '{"write":"ducks"}']);
  await http.stop();
  await b.close();

  const u = await open(tmp(), [], 'loop answer');
  const loop = await serve(u);
  assert.equal((await loop.post({ input: 'ducks', wait: true })).answer, 'loop answer');
  assert.equal(await u.harness.snapshot(WorkflowDoc, u.root.id, ctx), undefined);
  await loop.stop();
  await u.close();
});

test('a submission after a finished or failed run starts a fresh run in the same session', async () => {
  const s = await bound(tmp());
  const http = await serve(s);
  const first = await http.post({ input: 'one', requestId: 'r1', wait: true });
  const firstTask = (await doc(s)).task;
  assert.equal((await http.post({ input: 'one', requestId: 'r1', wait: true })).submissionId, first.submissionId, 'the same request joins its run');

  const failed = await http.post({ input: 'bad', requestId: 'r2', wait: true });
  assert.deepEqual([failed.status, failed.detail], ['unanswered', 'boom']);
  const failedTask = (await doc(s)).task;
  assert.notEqual(failedTask, firstTask);

  const again = await http.post({ input: 'two', requestId: 'r3', wait: true });
  assert.equal(again.status, 'done');
  const afterDoc = await doc(s);
  assert.notEqual(afterDoc.task, failedTask);
  assert.deepEqual(afterDoc.steps.map((r) => r.status), ['done']);
  assert.deepEqual((await s.harness.snapshot(Artifacts, s.root.id, ctx))!.kinds['test.note'].versions.map((v) => v.content), ['one', 'two'], 'the new run sees the session it ran in');
  await http.stop();
  await s.close();
});

test('POST /resume reruns a failed run from its step, and answers 409 when nothing failed', async () => {
  let broken = true;
  const flaky = defineWorkflow({ name: 'flaky', steps: [{ name: 'only', kind: 'code', run: () => { if (broken) throw new Error('boom'); return 'ok'; } }] });
  const s = await open(tmp(), workflowSessionExtensions({ workflow: 'flaky' }, { flaky }));
  const http = await serve(s);
  assert.equal((await http.resume()).status, 409);
  await s.submit('go', undefined, true);
  broken = false;
  const res = await http.resume();
  assert.equal(res.status, 202);
  await outcomeOf(s.harness, res.json.submissionId);
  assert.equal((await doc(s)).steps[0].status, 'done');
  assert.equal((await http.resume()).status, 409);
  await http.stop();
  await s.close();
});

test('chat tools work when a session restarts mid-chat-turn and resumes without dispatch', async () => {
  const dir = tmp();
  const chatFlow = defineWorkflow({
    name: 'chat-echo',
    steps: [{ name: 'only', kind: 'code', run: async (c) => c.input }],
    chat: {
      prompt: 'Answer about the run.',
      tools: [defineTool({
        name: 'read_run', description: 'Read the latest run.', parameters: obj({}, { open: true }),
        async execute(_args, api, c) {
          const run = await latestRun(api, c);
          return { output: [{ type: 'text', text: JSON.stringify(run?.results ?? null) }] };
        },
      })],
    },
  });
  const openChat = (...steps: FauxResponseStep[]) => open(dir, workflowSessionExtensions({ workflow: 'chat-echo' }, { 'chat-echo': chatFlow }), ...steps);

  let inFlight!: () => void;
  const started = new Promise<void>((r) => { inFlight = r; });
  const first = await openChat((_c, opts) => new Promise((_res, rej) => {
    inFlight();
    opts?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
  }) as never);
  assert.equal((await first.submit('ducks', 'start:1', true)).status, 'done');
  const firstTask = (await doc(first)).task;

  const chat = await first.submit('Check the run and rerun it', undefined, false);
  await started;
  await first.close();

  const seenResults: string[] = [];
  const resumed = await openChat(
    () => fauxAssistantMessage([fauxToolCall('read_run', {}), fauxToolCall('rerun_job', {})], { stopReason: 'toolUse' }),
    (c) => {
      for (const m of c.messages) if (m.role === 'toolResult') seenResults.push(contentText(m.content));
      return fauxAssistantMessage('done');
    },
  );
  const settled = await (await resumed.harness.submission(chat.submissionId as never, ctx))!.wait(ctx);
  assert.equal(settled.status, 'done');
  assert.ok(seenResults.some((r) => r.includes('"only":"ducks"')), `expected read_run result, got: ${JSON.stringify(seenResults)}`);
  assert.ok(seenResults.some((r) => r.includes('Started run')), `expected rerun_job result, got: ${JSON.stringify(seenResults)}`);
  const secondTask = (await doc(resumed)).task!;
  assert.notEqual(secondTask, firstTask);
  assert.equal((await outcomeOf(resumed.harness, secondTask)).status, 'completed');
  await resumed.close();
});

test('non-waiting dedupe polls return placed while running and done/unanswered once terminal', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const gated = defineWorkflow({
    name: 'gated',
    steps: [{
      name: 'only', kind: 'code',
      run: async (c) => {
        if (c.input === 'wait') await gate;
        if (c.input === 'bad') throw new Error('boom');
        return c.input;
      },
    }],
  });
  const s = await open(tmp(), workflowSessionExtensions({ workflow: 'gated' }, { gated }));
  const http = await serve(s);
  try {
    const placed = await http.post({ input: 'wait', requestId: 'poll-1' });
    assert.equal(placed.status, 'placed');
    const stillRunning = await http.post({ input: 'wait', requestId: 'poll-1' });
    assert.deepEqual([stillRunning.status, stillRunning.submissionId], ['placed', placed.submissionId]);

    release();
    await outcomeOf(s.harness, String(placed.submissionId));
    const settled = await http.post({ input: 'wait', requestId: 'poll-1' });
    assert.deepEqual([settled.status, settled.answer], ['done', '{"only":"wait"}']);

    const failStart = await http.post({ input: 'bad', requestId: 'poll-2' });
    await outcomeOf(s.harness, String(failStart.submissionId));
    const failed = await http.post({ input: 'bad', requestId: 'poll-2' });
    assert.deepEqual([failed.status, failed.detail], ['unanswered', 'boom']);
  } finally {
    await http.stop();
    await s.close();
  }
});
