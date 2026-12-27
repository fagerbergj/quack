import assert from 'node:assert/strict';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseFactory, type Message } from '@earendil-works/pi-ai';
import { num, obj, str } from '@earendil-works/pi-schema';
import { answerQuestion, Artifacts, Failures, pendingQuestions, Questions, seal, type ArtifactKind } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { manifest as judgeManifest, type JudgeConfig, type Judged } from '@quack/judge';
import { openSession, sessionFacts, startLifecycleSender } from '@quack/session';
import { defineWorkflow, outcomeOf, resumeWorkflow, runWorkflow, startWorkflow, WorkflowDoc, workflowExtension, type Workflow } from '../src/index.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());
const tmp = () => dirs.make('quack-wf-');
const JF = { kind: 'person', name: 'jf' } as const;

const open = (dir: string, workflow: Workflow, ...replies: (string | FauxResponseFactory)[]) =>
  openWith(dir, workflow, undefined, ...replies);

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

async function asked(s: Open) {
  await s.root.commit(async (tx) => { await tx.doc(Questions, s.root.id); }, ctx);
  const watch = (await s.harness.watchDoc(Questions, s.root.id, ctx))!;
  try {
    return await new Promise<ReturnType<typeof pendingQuestions>>((resolve) => {
      const openQ = () => pendingQuestions(watch.value);
      if (openQ().length) return resolve(openQ());
      watch.start(async () => { if (openQ().length) resolve(openQ()); });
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
  const s = await open(tmp(), workflow, 'Sure: {"top": 3}');
  const outcome = await runWorkflow(s.harness, s.root, workflow, null);

  assert.equal(outcome.status, 'completed');
  assert.deepEqual(outcome.status === 'completed' && outcome.result, { gather: { items: [1, 2, 3] }, rank: { top: 3 }, report: 'top is 3' });
  const steps = (await doc(s)).steps;
  assert.deepEqual(steps.map((r) => [r.name, r.kind, r.status]), [['gather', 'code', 'done'], ['rank', 'model', 'done'], ['report', 'code', 'done']]);
  assert.ok(steps.every((r) => r.startedAt !== null && r.durationMs !== null && r.durationMs >= 0));
  assert.equal((await s.harness.snapshot(Artifacts, s.root.id, ctx))!.kinds['test.note'].versions[0].content, 'ducks');
  await s.close();
});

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
      { name: 'first', kind: 'code', run: async () => { await appendFile(posted, 'posted\n'); return ++runs.first; } },
      {
        name: 'second', kind: 'code',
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
  const dir = tmp();
  const posted = join(dir, 'posted.txt');
  const opened = async (hang: boolean) => { const s = await open(dir, build(hang)); return sender ? withSender(s, dir) : s; };
  const a = await opened(true);
  const run = await startWorkflow(a.harness, a.root, build(true), null);
  const running = outcomeOf(a.harness, run).catch(() => undefined);
  await inStep;
  await a.close();
  await running;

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
  const s = await open(tmp(), workflow, bad, bad, bad);
  const outcome = await runWorkflow(s.harness, s.root, workflow, null);

  assert.equal(outcome.status, 'failed');
  const [rank, afterStep] = (await doc(s)).steps;
  assert.equal(rank.status, 'failed');
  assert.match(rank.error!, /step rank:.*top/s);
  assert.equal(afterStep.status, 'pending');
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
  const s = await open(tmp(), workflow);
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
  const s = await open(tmp(), workflow);
  assert.equal((await runWorkflow(s.harness, s.root, workflow, null)).status, 'failed');
  await s.root.commit(async (tx) => { (await tx.doc(WorkflowDoc, s.root.id)).kept = null; }, ctx);

  broken = false;
  const outcome = await outcomeOf(s.harness, (await resumeWorkflow(s.harness, s.root, workflow))!);
  assert.deepEqual(outcome.status === 'completed' && outcome.result, { first: { n: 2 }, second: '{"first":{"n":2}}' });
  assert.deepEqual(runs, { first: 2, second: 2 });
  await s.close();
});

const reply = (text: string, seen: Message[][]): FauxResponseFactory => (context) => {
  seen.push([...context.messages]);
  return fauxAssistantMessage(text);
};

test('a model reply that breaks the schema is repaired with the error and the first reply', async () => {
  const seen: Message[][] = [];
  const s = await open(tmp(), capped, reply('{"summary": "far too long"}', seen), reply('{"summary": "ok"}', seen));
  assert.equal((await runWorkflow(s.harness, s.root, capped, null)).status, 'completed');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(JSON.stringify(seen[1][1]), /far too long/);
  assert.match(JSON.stringify(seen[1][2]), /summary.*expected at most 5 characters/s);
  await s.close();
});

test('a model step that keeps breaking its schema fails with the last error after two repairs', async () => {
  const seen: Message[][] = [];
  const s = await open(tmp(), capped, reply('{"summary": "too long 1"}', seen), reply('{"summary": "too long 2"}', seen), reply('{"summary": "too long 3"}', seen));
  assert.equal((await runWorkflow(s.harness, s.root, capped, null)).status, 'failed');
  assert.equal(seen.length, 3);
  assert.match((await doc(s)).steps[0].error!, /step decide:.*summary/s);
  await s.close();
});

test('a model reply that is valid the first time is asked for once', async () => {
  const seen: Message[][] = [];
  const s = await open(tmp(), capped, reply('{"summary": "ok"}', seen), reply('{"summary": "again"}', seen));
  assert.equal((await runWorkflow(s.harness, s.root, capped, null)).status, 'completed');
  assert.equal(seen.length, 1);
  await s.close();
});

test('a decision step waits for a person across a restart and resumes on the answer', async () => {
  const build = () => defineWorkflow({
    name: 'decide',
    steps: [
      { name: 'pick', kind: 'decision', point: () => ({ question: 'Who starts?', options: ['Pollard', 'Stevenson'] }), resolvers: [{ id: 'unsure', resolve: async () => undefined }] },
      { name: 'announce', kind: 'code', run: (c) => `start ${(c.prior.pick as { choice: string }).choice}` },
    ],
  });
  const dir = tmp();
  const a = await open(dir, build());
  const id = await startWorkflow(a.harness, a.root, build(), null);
  const running = outcomeOf(a.harness, id).catch(() => undefined);
  const [ask] = await asked(a);
  assert.equal(ask.question, 'Who starts?');
  assert.equal((await doc(a)).steps[0].status, 'waiting');
  await a.close();
  await running;

  const b = await open(dir, build());
  assert.equal(await answerQuestion(b.root, ask.id, 'Maybe', JF, ctx), 'bad-choice', 'only a listed option answers');
  assert.equal(await answerQuestion(b.root, ask.id, { text: 'Maybe' }, JF, ctx), 'bad-choice', 'a decision step takes labels only');
  assert.equal(await answerQuestion(b.root, ask.id, { choice: 'Pollard', note: 'x' }, JF, ctx), 'bad-choice', 'and no note');
  assert.equal(await answerQuestion(b.root, ask.id, 'Pollard', JF, ctx), 'ok');
  assert.equal(await answerQuestion(b.root, ask.id, 'Stevenson', JF, ctx), 'answered', 'the first answer stands');
  const outcome = await runWorkflow(b.harness, b.root, build(), null);
  assert.equal(outcome.status === 'completed' && (outcome.result as { announce: string }).announce, 'start Pollard');
  await b.close();
});

const sayOk = { name: 'says-ok', version: 1, threshold: 1, criteria: [{ id: 'tone', checks: [{ id: 'says_ok', label: 'Does not say ok', weight: 'gate' as const, code: (a: string) => ({ met: a.includes('ok') ? 1 : 0, detail: 'the text must say ok' }) }] }] };
const card: ArtifactKind = { kind: 'test.card', path: 'card.md' };
const codeOnly = (inputs: Judged['inputs'] = async () => ({})): Judged => ({ rubric: sayOk, declaration: { scopes: {}, checks: {} }, inputs });
const judgedFlow = defineWorkflow({
  name: 'judged',
  steps: [{ name: 'card', kind: 'judged', artifact: card, schema: obj({ text: str() }, { open: true }), prompt: () => 'write the text', card: (_c, d) => d as object, judge: () => codeOnly() }],
});

async function runJudged(judge: JudgeConfig | undefined, ...replies: FauxResponseFactory[]) {
  const s = await openWith(tmp(), judgedFlow, judge, ...replies);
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
  assert.deepEqual([seen.length, versions.length], [1, 1]);
});

test('an answer the model repeats unchanged ends the step with the verdict its version already has', async () => {
  const seen: Message[][] = [];
  const { outcome, versions } = await runJudged({ maxRevisions: 3 }, reply('{"text": "no"}', seen), reply('{"text": "no"}', seen));
  assert.deepEqual([seen.length, versions.length], [2, 1]);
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
  const dir = tmp();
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
  assert.deepEqual(outcome.status === 'completed' && (outcome.result as { card: { revisions: number } }).card.revisions, 1);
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
  const askedRubric = { name: 'asks', version: 1, threshold: 0.5, criteria: [{ id: 'c', checks: [{ id: 'q', label: 'q', weight: 1 }] }] };
  const declaration = { scopes: { review: { split: { name: 'whole', from: 'text' } } }, checks: { q: { scope: 'review', question: { type: 'bool' as const, instructions: 'Is it fine?' }, aggregate: { name: 'all' as const } } } };
  const flow = defineWorkflow({
    name: 'judged-outage',
    steps: [{ name: 'card', kind: 'judged', artifact: card, schema: obj({ text: str() }, { open: true }), prompt: () => 'write the text', card: (_c, d) => d as object, judge: () => ({ rubric: askedRubric, declaration, inputs: async () => ({ text: 'x' }) }) }],
  });
  const busy = fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 concurrency_limit' });
  const s = await openWith(tmp(), flow, { maxRevisions: 1 }, reply('{"text": "ok"}', []), () => busy);
  const outcome = await runWorkflow(s.harness, s.root, flow, null);
  const versions = (await s.harness.snapshot(Artifacts, s.root.id, ctx))!.kinds['test.card'].versions;
  await s.close();
  assert.equal(outcome.status, 'failed');
  assert.equal(versions[0].verdict ?? null, null, 'an outage is not a verdict');
});

async function runThrowing(failures: number, texts: string[]) {
  const seen: Message[][] = [];
  let builds = 0;
  const flow = defineWorkflow({
    name: 'built',
    steps: [{
      name: 'card', kind: 'judged', artifact: card, schema: obj({ text: str() }, { open: true }), prompt: () => 'write the text',
      card: (_c, d) => { if (builds++ < failures) throw new Error('the card builder rejects this'); return d as object; },
      judge: () => codeOnly(),
    }],
  });
  const s = await open(tmp(), flow, ...texts.map((t) => reply(t, seen)));
  const outcome = await runWorkflow(s.harness, s.root, flow, null);
  await s.close();
  return { outcome, seen, builds };
}

test('a judged step whose builder throws once completes after one repair turn that shows the error', async () => {
  const { outcome, seen, builds } = await runThrowing(1, ['{"text": "ok"}', '{"text": "ok again"}']);
  assert.deepEqual([outcome.status, builds], ['completed', 2]);
  assert.match(JSON.stringify(seen[1].at(-1)), /That answer was rejected:\\nthe card builder rejects this/);
});

test('a judged step whose builder keeps throwing fails with its message after the repair turns', async () => {
  const { outcome, seen } = await runThrowing(99, ['{"text": "a"}', '{"text": "b"}', '{"text": "c"}']);
  assert.deepEqual([outcome.status, seen.length], ['failed', 3]);
  assert.match(JSON.stringify(outcome), /the card builder rejects this/);
});

async function openFreeTextDecision(name: string) {
  const build = () => defineWorkflow({
    name,
    steps: [{ name: 'pick', kind: 'decision', point: () => ({ question: 'Who starts?', options: ['Pollard', 'Stevenson'], freeText: true }), resolvers: [{ id: 'unsure', resolve: async () => undefined }] }],
  });
  const s = await open(tmp(), build());
  const running = runWorkflow(s.harness, s.root, build(), null);
  const [ask] = await asked(s);
  return { s, ask, running };
}

test('a free-text decision takes a trimmed, bounded text or a note on a label, and the answer carries them', async () => {
  const { s, ask, running } = await openFreeTextDecision('free');
  for (const [input, label] of [
    [{ text: '   ' }, 'empty text'],
    [{ text: 'x'.repeat(2001) }, 'too long'],
    [{ choice: 'Pollard', text: 'both' }, 'choice and text together'],
    [{ choice: 'Maybe', note: 'x' }, 'a note does not excuse an unlisted choice'],
  ] as const) {
    assert.equal(await answerQuestion(s.root, ask.id, input, JF, ctx), 'bad-choice', label);
  }
  assert.equal(await answerQuestion(s.root, ask.id, { text: '  Neither, rest both  ' }, JF, ctx), 'ok');
  const stored = (await s.harness.snapshot(Questions, s.root.id, ctx))!.items[ask.id]!.answer;
  assert.deepEqual([stored?.text, stored?.choice], ['Neither, rest both', 'Neither, rest both']);
  await running;
  await s.close();
});

test('a note rides with a listed choice and is trimmed', async () => {
  const { s, ask, running } = await openFreeTextDecision('note');
  assert.equal(await answerQuestion(s.root, ask.id, { choice: 'Pollard', note: '  indoor game  ' }, JF, ctx), 'ok');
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
  const s = await openWith(tmp(), flow, { maxRevisions: 1 }, 'not-json', '{"summary": "ok"}', '{"text": "nope"}', '{"text": "ok"}');
  assert.equal((await runWorkflow(s.harness, s.root, flow, null)).status, 'completed');
  const steps = (await doc(s)).steps;
  assert.deepEqual([steps[0]!.turns, steps[1]!.turns], [2, 2]);
  assert.ok((steps[0]!.usage?.input ?? 0) > 0 && (steps[0]!.usage?.output ?? 0) > 0, 'model step records token usage');
  assert.ok((steps[1]!.usage?.input ?? 0) > 0 && (steps[1]!.usage?.output ?? 0) > 0, 'judged step sums token usage across revisions');
  await s.close();
});
