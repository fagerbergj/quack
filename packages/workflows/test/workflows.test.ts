import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseFactory, type Message } from '@earendil-works/pi-ai';
import { num, obj, str } from '@earendil-works/pi-schema';
import { answerQuestion, Artifacts, Failures, pendingQuestions, Questions, seal, type ArtifactKind } from '@quack/sdk';
import { manifest as judgeManifest, type JudgeConfig, type Judged } from '@quack/judge';
import { openSession, sessionFacts, startLifecycleSender } from '@quack/session';
import { defineWorkflow, outcomeOf, resumeWorkflow, runWorkflow, startWorkflow, WorkflowDoc, workflowExtension, type Workflow } from '../src/index.ts';

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
const tmp = async () => { const d = await mkdtemp(join(tmpdir(), 'quack-wf-')); dirs.push(d); return d; };

function open(dir: string, workflow: Workflow, ...replies: (string | FauxResponseFactory)[]) {
  return openWith(dir, workflow, undefined, ...replies);
}

// `judge` installs the judge extension first, as an agent enabling it would.
async function openWith(dir: string, workflow: Workflow, judge: JudgeConfig | undefined, ...replies: (string | FauxResponseFactory)[]) {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(replies.map((r) => (typeof r === 'string' ? fauxAssistantMessage(r) : r)));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const judged = judge ? await judgeManifest.session!(judge, {}, []) : [];
  return openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [...judged, workflowExtension([workflow])] } });
}

type Open = Awaited<ReturnType<typeof open>>;
const doc = async (s: Open) => (await s.harness.snapshot(WorkflowDoc, s.root.id, ctx))!;

// The first open question; touching the document first lets it be watched before anything has asked.
async function asked(s: Open) {
  await s.root.commit(async (tx) => { await tx.doc(Questions, s.root.id); }, ctx);
  const watch = (await s.harness.watchDoc(Questions, s.root.id, ctx))!;
  try {
    return await new Promise<ReturnType<typeof pendingQuestions>>((resolve) => {
      const open = () => pendingQuestions(watch.value);
      if (open().length) return resolve(open());
      watch.start(async () => { if (open().length) resolve(open()); });
    });
  } finally {
    await watch.stop();
  }
}

const note: ArtifactKind = { kind: 'test.note', path: 'note.md' };

test('a code, model and code workflow completes, records its steps and seals its artifact', async () => {
  const workflow = defineWorkflow({
    name: 'three',
    steps: [
      { name: 'gather', kind: 'code', run: async (c) => { await c.api.env!.writeFile('note.md', 'ducks', ctx); await seal(c.api, note, ctx); return { items: [1, 2, 3] }; } },
      { name: 'rank', kind: 'model', schema: obj({ top: num() }, { open: true }), prompt: (c) => `Pick the best of ${JSON.stringify(c.prior.gather)}` },
      { name: 'report', kind: 'code', run: (c) => `top is ${(c.prior.rank as { top: number }).top}` },
    ],
  });
  const s = await open(await tmp(), workflow, 'Sure: {"top": 3}');
  const outcome = await runWorkflow(s.harness, s.root, workflow, null);

  assert.equal(outcome.status, 'completed');
  assert.deepEqual(outcome.status === 'completed' && outcome.result, { gather: { items: [1, 2, 3] }, rank: { top: 3 }, report: 'top is 3' });
  const steps = (await doc(s)).steps;
  assert.deepEqual(steps.map((r) => [r.name, r.kind, r.status]), [['gather', 'code', 'done'], ['rank', 'model', 'done'], ['report', 'code', 'done']]);
  assert.ok(steps.every((r) => r.startedAt !== null && r.durationMs !== null && r.durationMs >= 0));
  const sealed = await s.harness.snapshot(Artifacts, s.root.id, ctx);
  assert.equal(sealed!.kinds['test.note'].versions[0].content, 'ducks');
  await s.close();
});

// Prod's runtime mounts the lifecycle sender, and with it a task-graph watch, right after the session opens (runtime/src/main.ts).
async function withSender(s: Open, dir: string) {
  const acking = (async (_url, init) => Response.json({ acked: JSON.parse(init!.body as string).events.at(-1).seq })) as typeof fetch;
  const sender = await startLifecycleSender(s, { url: 'http://distributor', token: 't', key: 'k', facts: () => sessionFacts(dir), fetch: acking, setTimer: () => () => {}, sweep: s.withdrawEnded });
  return { ...s, close: async () => { await sender.stop(); await s.close(); } };
}

for (const sender of [false, true]) test(`a crash mid-step resumes that run at that step without rerunning earlier ones${sender ? ', with the lifecycle sender mounted' : ''}`, async () => {
  const runs = { first: 0, second: 0 };
  let entered: () => void;
  const inStep = new Promise<void>((r) => (entered = r));
  const build = (hang: boolean) => defineWorkflow({
    name: 'resume',
    steps: [
      // A side effect outside the session, as a posted message would be.
      { name: 'first', kind: 'code', run: async () => { await appendFile(posted, 'posted\n'); return ++runs.first; } },
      {
        name: 'second',
        kind: 'code',
        run: async (c) => {
          runs.second++;
          if (!hang) return 'finished';
          entered();
          await new Promise((_, reject) => c.signal.addEventListener('abort', () => reject(c.signal.reason)));
          return 'unreachable';
        },
      },
    ],
  });
  const dir = await tmp();
  const posted = join(dir, 'posted.txt');
  const opened = async (hang: boolean) => { const s = await open(dir, build(hang)); return sender ? withSender(s, dir) : s; };
  const a = await opened(true);
  const run = await startWorkflow(a.harness, a.root, build(true), null);
  const running = outcomeOf(a.harness, run).catch(() => undefined);
  await inStep;
  await a.close();
  await running;

  // Reopening resumes the run by itself; waiting on that run, not starting one, keeps this independent of when it ends.
  const b = await opened(false);
  assert.equal((await doc(b)).task, run);
  const outcome = await outcomeOf(b.harness, run);
  assert.deepEqual(outcome.status === 'completed' && outcome.result, { first: 1, second: 'finished' });
  assert.deepEqual(runs, { first: 1, second: 2 });
  assert.equal(await readFile(posted, 'utf8'), 'posted\n');
  assert.deepEqual((await doc(b)).steps.map((r) => r.status), ['done', 'done']);
  await b.close();
});

test('a model reply that fails the schema fails the step and stops the workflow', async () => {
  let ranAfter = false;
  const workflow = defineWorkflow({
    name: 'strict',
    steps: [
      { name: 'rank', kind: 'model', schema: obj({ top: num() }, { open: true }), prompt: () => 'rank' },
      { name: 'after', kind: 'code', run: () => { ranAfter = true; return null; } },
    ],
  });
  const bad = '{"top": "three"}';
  const s = await open(await tmp(), workflow, bad, bad, bad);
  const outcome = await runWorkflow(s.harness, s.root, workflow, null);

  assert.equal(outcome.status, 'failed');
  const [rank, after] = (await doc(s)).steps;
  assert.equal(rank.status, 'failed');
  assert.match(rank.error!, /step rank:.*top/s);
  assert.equal(after.status, 'pending');
  assert.equal(ranAfter, false);
  await s.close();
});

const capped = defineWorkflow({
  name: 'capped',
  steps: [{ name: 'decide', kind: 'model', schema: obj({ summary: str({ maxLength: 5 }) }, { open: true }), prompt: () => 'summarize' }],
});

test('resuming a failed run reruns the failed step and later ones, keeping the earlier results', async () => {
  const runs = { first: 0, second: 0, third: 0 };
  let broken = true;
  const workflow = defineWorkflow({
    name: 'retry',
    steps: [
      { name: 'first', kind: 'code', run: () => ({ n: ++runs.first }) },
      { name: 'second', kind: 'code', run: () => { runs.second++; if (broken) throw new Error('boom'); return 'fixed'; } },
      { name: 'third', kind: 'code', run: (c) => { runs.third++; return JSON.stringify(c.prior); } },
    ],
  });
  const s = await open(await tmp(), workflow);
  assert.equal((await runWorkflow(s.harness, s.root, workflow, 'in')).status, 'failed');
  assert.equal((await doc(s)).steps[1].status, 'failed');
  assert.equal((await s.harness.snapshot(Failures, s.root.id, ctx))!.items.second.error, 'boom');

  broken = false;
  const outcome = await outcomeOf(s.harness, (await resumeWorkflow(s.harness, s.root, workflow))!);
  assert.deepEqual(outcome.status === 'completed' && outcome.result, { first: { n: 1 }, second: 'fixed', third: '{"first":{"n":1},"second":"fixed"}' });
  assert.deepEqual(runs, { first: 1, second: 2, third: 1 });
  assert.deepEqual((await doc(s)).steps.map((r) => [r.status, r.error]), [['done', null], ['done', null], ['done', null]]);
  assert.equal((await s.harness.snapshot(Failures, s.root.id, ctx))!.items.second.error, null);
  assert.equal(await resumeWorkflow(s.harness, s.root, workflow), null);
  await s.close();
});

test('a failed run with no kept results resumes at the first step that has none and completes', async () => {
  const runs = { first: 0, second: 0 };
  let broken = true;
  const workflow = defineWorkflow({
    name: 'nokept',
    steps: [
      { name: 'first', kind: 'code', run: () => ({ n: ++runs.first }) },
      { name: 'second', kind: 'code', run: (c) => { runs.second++; if (broken) throw new Error('boom'); return JSON.stringify(c.prior); } },
    ],
  });
  const s = await open(await tmp(), workflow);
  assert.equal((await runWorkflow(s.harness, s.root, workflow, null)).status, 'failed');
  // A run that failed before `kept` was recorded.
  await s.root.commit(async (tx) => { (await tx.doc(WorkflowDoc, s.root.id)).kept = null; }, ctx);

  broken = false;
  const outcome = await outcomeOf(s.harness, (await resumeWorkflow(s.harness, s.root, workflow))!);
  assert.deepEqual(outcome.status === 'completed' && outcome.result, { first: { n: 2 }, second: '{"first":{"n":2}}' });
  assert.deepEqual(runs, { first: 2, second: 2 });
  await s.close();
});

// Answers with `text` and records the messages each request carried.
const reply = (text: string, seen: Message[][]): FauxResponseFactory => (context) => {
  seen.push([...context.messages]);
  return fauxAssistantMessage(text);
};

test('a model reply that breaks the schema is repaired with the error and the first reply', async () => {
  const seen: Message[][] = [];
  const s = await open(await tmp(), capped, reply('{"summary": "far too long"}', seen), reply('{"summary": "ok"}', seen));
  const outcome = await runWorkflow(s.harness, s.root, capped, null);

  assert.equal(outcome.status, 'completed');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(JSON.stringify(seen[1][1]), /far too long/);
  assert.match(JSON.stringify(seen[1][2]), /summary.*expected at most 5 characters/s);
  await s.close();
});

test('a model step that keeps breaking its schema fails with the last error after two repairs', async () => {
  const seen: Message[][] = [];
  const s = await open(await tmp(), capped, reply('{"summary": "too long 1"}', seen), reply('{"summary": "too long 2"}', seen), reply('{"summary": "too long 3"}', seen));
  const outcome = await runWorkflow(s.harness, s.root, capped, null);

  assert.equal(outcome.status, 'failed');
  assert.equal(seen.length, 3);
  assert.match((await doc(s)).steps[0].error!, /step decide:.*summary/s);
  await s.close();
});

test('a model reply that is valid the first time is asked for once', async () => {
  const seen: Message[][] = [];
  const s = await open(await tmp(), capped, reply('{"summary": "ok"}', seen), reply('{"summary": "again"}', seen));
  const outcome = await runWorkflow(s.harness, s.root, capped, null);

  assert.equal(outcome.status, 'completed');
  assert.equal(seen.length, 1);
  await s.close();
});

test('a decision step waits for a person across a restart and resumes on the answer', async () => {
  const build = () => defineWorkflow({
    name: 'decide',
    steps: [
      {
        name: 'pick',
        kind: 'decision',
        point: () => ({ question: 'Who starts?', options: ['Pollard', 'Stevenson'] }),
        resolvers: [{ id: 'unsure', resolve: async () => undefined }],
      },
      { name: 'announce', kind: 'code', run: (c) => `start ${(c.prior.pick as { choice: string }).choice}` },
    ],
  });
  const dir = await tmp();
  const a = await open(dir, build());
  const id = await startWorkflow(a.harness, a.root, build(), null); // the document exists once the run does
  const running = outcomeOf(a.harness, id).catch(() => undefined);
  const [ask] = await asked(a);
  assert.equal(ask.question, 'Who starts?');
  assert.equal((await doc(a)).steps[0].status, 'waiting');
  await a.close();
  await running;

  const b = await open(dir, build());
  assert.equal(await answerQuestion(b.root, ask.id, 'Maybe', { kind: 'person', name: 'jf' }, ctx), 'bad-choice', 'only a listed option answers');
  assert.equal(await answerQuestion(b.root, ask.id, { text: 'Maybe' }, { kind: 'person', name: 'jf' }, ctx), 'bad-choice', 'a decision step takes labels only');
  assert.equal(await answerQuestion(b.root, ask.id, { choice: 'Pollard', note: 'x' }, { kind: 'person', name: 'jf' }, ctx), 'bad-choice', 'and no note');
  assert.equal(await answerQuestion(b.root, ask.id, 'Pollard', { kind: 'person', name: 'jf' }, ctx), 'ok');
  assert.equal(await answerQuestion(b.root, ask.id, 'Stevenson', { kind: 'person', name: 'jf' }, ctx), 'answered', 'the first answer stands');
  const outcome = await runWorkflow(b.harness, b.root, build(), null);
  assert.equal(outcome.status === 'completed' && (outcome.result as { announce: string }).announce, 'start Pollard');
  await b.close();
});

const sayOk = { name: 'says-ok', version: 1, threshold: 1, criteria: [{ id: 'tone', checks: [{ id: 'says_ok', label: 'Does not say ok', weight: 'gate' as const, code: (a: string) => ({ met: a.includes('ok') ? 1 : 0, detail: 'the text must say ok' }) }] }] };
// Its own kind, so the judge's registration never reaches the other tests' test.note seals.
const card: ArtifactKind = { kind: 'test.card', path: 'card.md' };
const codeOnly = (inputs: Judged['inputs'] = async () => ({})): Judged => ({ rubric: sayOk, declaration: { scopes: {}, checks: {} }, inputs });
const judgedFlow = defineWorkflow({
  name: 'judged',
  steps: [{ name: 'card', kind: 'judged', artifact: card, schema: obj({ text: str() }, { open: true }), prompt: () => 'write the text', card: (_c, d) => d as object, judge: () => codeOnly() }],
});

async function runJudged(judge: JudgeConfig | undefined, ...replies: FauxResponseFactory[]) {
  const s = await openWith(await tmp(), judgedFlow, judge, ...replies);
  const outcome = await runWorkflow(s.harness, s.root, judgedFlow, null);
  const versions = (await s.harness.snapshot(Artifacts, s.root.id, ctx))!.kinds['test.card'].versions;
  await s.close();
  return { outcome, versions };
}

test('a judged card that fails is revised once with its own answer and the judge\'s notes, and sealed as v2', async () => {
  const seen: Message[][] = [];
  const { outcome, versions } = await runJudged({ maxRevisions: 1 }, reply('{"text": "fine"}', seen), reply('{"text": "ok"}', seen));

  assert.equal(outcome.status, 'completed');
  assert.deepEqual(versions.map((v) => [v.version, (v.verdict as { passed: boolean }).passed]), [[1, false], [2, true]]);
  assert.deepEqual(seen[1].map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(JSON.stringify(seen[1][1]), /fine/);
  assert.match(JSON.stringify(seen[1][2]), /tone\.says_ok.*the text must say ok/s);
});

test('a judged card that passes is not revised', async () => {
  const seen: Message[][] = [];
  const { versions } = await runJudged({ maxRevisions: 1 }, reply('{"text": "ok"}', seen));
  assert.equal(seen.length, 1);
  assert.equal(versions.length, 1);
});

test('an answer the model repeats unchanged ends the step with the verdict its version already has', async () => {
  const seen: Message[][] = [];
  const { outcome, versions } = await runJudged({ maxRevisions: 3 }, reply('{"text": "no"}', seen), reply('{"text": "no"}', seen));
  assert.equal(seen.length, 2);
  assert.equal(versions.length, 1);
  assert.deepEqual(outcome.status === 'completed' && (outcome.result as { card: { passed: boolean } }).card.passed, false);
});

test('a crash while judging a revision resumes that revision: no answer is asked again and the count holds', async () => {
  let entered: () => void;
  const inJudge = new Promise<void>((r) => (entered = r));
  const build = (hang: boolean) => defineWorkflow({
    name: 'judged',
    steps: [{
      name: 'card', kind: 'judged', artifact: card, schema: obj({ text: str() }, { open: true }), prompt: () => 'write the text', card: (_c, d) => d as object,
      judge: () => codeOnly(async (_api, sealed, c) => {
        if (hang && sealed.version === 2) {
          entered();
          await new Promise((_, reject) => c.abortSignal!.addEventListener('abort', () => reject(c.abortSignal!.reason)));
        }
        return {};
      }),
    }],
  });
  const dir = await tmp();
  const before: Message[][] = [];
  const a = await openWith(dir, build(true), { maxRevisions: 1 }, reply('{"text": "fine"}', before), reply('{"text": "ok"}', before));
  const running = runWorkflow(a.harness, a.root, build(true), null).catch(() => undefined);
  await inJudge;
  await a.close();
  await running;

  const after: Message[][] = [];
  const b = await openWith(dir, build(false), { maxRevisions: 1 }, reply('{"text": "fine"}', after), reply('{"text": "ok"}', after));
  const outcome = await runWorkflow(b.harness, b.root, build(false), null);
  const versions = (await b.harness.snapshot(Artifacts, b.root.id, ctx))!.kinds['test.card'].versions;
  await b.close();
  assert.equal(after.length, 0, 'both answers were already given');
  assert.deepEqual(versions.map((v) => (v.verdict as { passed: boolean }).passed), [false, true]);
  assert.deepEqual(outcome.status === 'completed' && (outcome.result as { card: { version: number; revisions: number } }).card.revisions, 1);
});

test('a judged card still failing after the last revision is delivered with its failing verdict', async () => {
  const seen: Message[][] = [];
  const { outcome, versions } = await runJudged({ maxRevisions: 1 }, reply('{"text": "no"}', seen), reply('{"text": "nope"}', seen), reply('{"text": "never"}', seen));

  assert.equal(seen.length, 2);
  assert.deepEqual(versions.map((v) => (v.verdict as { passed: boolean }).passed), [false, false]);
  assert.equal((versions[1].verdict as { limitReached: boolean }).limitReached, true);
  assert.deepEqual(outcome.status === 'completed' && (outcome.result as { card: unknown }).card, { version: 2, revisions: 1, passed: false, score: 1, gatesFailed: ['tone.says_ok'] });
});

test('a judged step whose judge model gives no answer fails the step and attaches no verdict', async () => {
  const asked = { name: 'asks', version: 1, threshold: 0.5, criteria: [{ id: 'c', checks: [{ id: 'q', label: 'q', weight: 1 }] }] };
  const declaration = { scopes: { review: { split: { name: 'whole', from: 'text' } } }, checks: { q: { scope: 'review', question: { type: 'bool' as const, instructions: 'Is it fine?' }, aggregate: { name: 'all' as const } } } };
  const flow = defineWorkflow({
    name: 'judged-outage',
    steps: [{ name: 'card', kind: 'judged', artifact: card, schema: obj({ text: str() }, { open: true }), prompt: () => 'write the text', card: (_c, d) => d as object,
      judge: () => ({ rubric: asked, declaration, inputs: async () => ({ text: 'x' }) }) }],
  });
  const busy = fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 concurrency_limit' });
  const s = await openWith(await tmp(), flow, { maxRevisions: 1 }, reply('{"text": "ok"}', []), () => busy);
  const outcome = await runWorkflow(s.harness, s.root, flow, null);
  const versions = (await s.harness.snapshot(Artifacts, s.root.id, ctx))!.kinds['test.card'].versions;
  await s.close();
  assert.equal(outcome.status, 'failed');
  assert.equal(versions[0].verdict ?? null, null, 'an outage is not a verdict');
});

function throwingFlow(builds: { n: number }, failures: number) {
  return defineWorkflow({
    name: 'built',
    steps: [{
      name: 'card',
      kind: 'judged',
      schema: obj({ text: str() }, { open: true }),
      prompt: () => 'write the text',
      card: (_c, d) => {
        if (builds.n++ < failures) throw new Error('the card builder rejects this');
        return d as object;
      },
      artifact: card,
      judge: () => codeOnly(),
    }],
  });
}

test('a judged step whose builder throws once completes after one repair turn that shows the error', async () => {
  const seen: Message[][] = [];
  const builds = { n: 0 };
  const flow = throwingFlow(builds, 1);
  const s = await open(await tmp(), flow, reply('{"text": "ok"}', seen), reply('{"text": "ok again"}', seen));
  const outcome = await runWorkflow(s.harness, s.root, flow, null);
  await s.close();
  assert.equal(outcome.status, 'completed');
  assert.equal(builds.n, 2);
  assert.match(JSON.stringify(seen[1].at(-1)), /That answer was rejected:\\nthe card builder rejects this/);
});

test('a judged step whose builder keeps throwing fails with its message after the repair turns', async () => {
  const seen: Message[][] = [];
  const builds = { n: 0 };
  const flow = throwingFlow(builds, 99);
  const s = await open(await tmp(), flow, reply('{"text": "a"}', seen), reply('{"text": "b"}', seen), reply('{"text": "c"}', seen));
  const outcome = await runWorkflow(s.harness, s.root, flow, null);
  await s.close();
  assert.equal(outcome.status, 'failed');
  assert.match(JSON.stringify(outcome), /the card builder rejects this/);
  assert.equal(seen.length, 3);
});

test('a free-text decision takes a trimmed, bounded text or a note on a label, and the answer carries them', async () => {
  const build = () => defineWorkflow({
    name: 'free',
    steps: [{ name: 'pick', kind: 'decision', point: () => ({ question: 'Who starts?', options: ['Pollard', 'Stevenson'], freeText: true }), resolvers: [{ id: 'unsure', resolve: async () => undefined }] }],
  });
  const s = await open(await tmp(), build());
  const running = runWorkflow(s.harness, s.root, build(), null);
  const [ask] = await asked(s);
  assert.equal(await answerQuestion(s.root, ask.id, { text: '   ' }, { kind: 'person', name: 'jf' }, ctx), 'bad-choice', 'empty text');
  assert.equal(await answerQuestion(s.root, ask.id, { text: 'x'.repeat(2001) }, { kind: 'person', name: 'jf' }, ctx), 'bad-choice', 'too long');
  assert.equal(await answerQuestion(s.root, ask.id, { choice: 'Pollard', text: 'both' }, { kind: 'person', name: 'jf' }, ctx), 'bad-choice', 'choice and text together');
  assert.equal(await answerQuestion(s.root, ask.id, { choice: 'Maybe', note: 'x' }, { kind: 'person', name: 'jf' }, ctx), 'bad-choice', 'a note does not excuse an unlisted choice');
  assert.equal(await answerQuestion(s.root, ask.id, { text: '  Neither, rest both  ' }, { kind: 'person', name: 'jf' }, ctx), 'ok');
  const stored = (await s.harness.snapshot(Questions, s.root.id, ctx))!.items[ask.id]!.answer;
  assert.deepEqual([stored?.text, stored?.choice], ['Neither, rest both', 'Neither, rest both']);
  await running;
  await s.close();
});

test('a note rides with a listed choice and is trimmed', async () => {
  const build = () => defineWorkflow({
    name: 'note',
    steps: [{ name: 'pick', kind: 'decision', point: () => ({ question: 'Who starts?', options: ['Pollard', 'Stevenson'], freeText: true }), resolvers: [{ id: 'unsure', resolve: async () => undefined }] }],
  });
  const s = await open(await tmp(), build());
  const running = runWorkflow(s.harness, s.root, build(), null);
  const [ask] = await asked(s);
  assert.equal(await answerQuestion(s.root, ask.id, { choice: 'Pollard', note: '  indoor game  ' }, { kind: 'person', name: 'jf' }, ctx), 'ok');
  const stored = (await s.harness.snapshot(Questions, s.root.id, ctx))!.items[ask.id]!.answer;
  assert.deepEqual([stored?.choice, stored?.note, stored?.text], ['Pollard', 'indoor game', undefined]);
  await running;
  await s.close();
});

test('model and judged workflow steps record LLM turns and token usage on StepRecord', async () => {
  const flow = defineWorkflow({
    name: 'telemetry',
    steps: [
      { name: 'draft', kind: 'model', schema: obj({ summary: str() }, { open: true }), prompt: () => 'summarize' },
      { name: 'card', kind: 'judged', artifact: card, schema: obj({ text: str() }, { open: true }), prompt: () => 'write card', card: (_c, d) => d as object, judge: () => codeOnly() },
    ],
  });
  const s = await openWith(
    await tmp(),
    flow,
    { maxRevisions: 1 },
    'not-json',
    '{"summary": "ok"}',
    '{"text": "nope"}',
    '{"text": "ok"}',
  );
  const outcome = await runWorkflow(s.harness, s.root, flow, null);
  assert.equal(outcome.status, 'completed');
  const steps = (await doc(s)).steps;
  assert.equal(steps[0]!.turns, 2);
  assert.ok((steps[0]!.usage?.input ?? 0) > 0 && (steps[0]!.usage?.output ?? 0) > 0, 'model step records token usage');
  assert.equal(steps[1]!.turns, 2);
  assert.ok((steps[1]!.usage?.input ?? 0) > 0 && (steps[1]!.usage?.output ?? 0) > 0, 'judged step sums token usage across revisions');
  await s.close();
});
