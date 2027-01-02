import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension } from '@earendil-works/pi-durable';
import { tempDirs } from '@quack/sdk/testing';
import { escalateTool, openLive, userTexts } from './helpers.ts';
import { nextFrame, runEnded } from './ws-helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

test('follow-ups queued during a run all reach the model together in the next turn', async (t) => {
  const calls: string[][] = [];
  const answer = (text: string) => (context: { messages: Array<{ role: string; content: unknown }> }) => {
    calls.push(userTexts(context));
    return text === 'tool' ? fauxAssistantMessage(fauxToolCall('escalate', {}), { stopReason: 'toolUse' }) : fauxAssistantMessage(text);
  };
  const live = await openLive({
    dir: dirs.make('quack-live-'),
    responses: ['tool', 'A', 'B', 'C', 'D'].map(answer) as never,
    extensions: [defineExtension({ name: 'demo', tools: [escalateTool(['Pollard'])] })],
  });
  t.after(() => live.stop());

  const asked = nextFrame(live.ws, (f) => f.type === 'standing' && f.questions.length === 1);
  const invoke = (input: string, wait = false) => fetch(`${live.base}/invocations`, { method: 'POST', body: JSON.stringify({ input, wait, whenBusy: 'followUp' }) }).then((r) => r.json());
  await invoke('go');
  const [question] = (await asked).questions;
  assert.deepEqual([(await invoke('one')).status, (await invoke('two')).status], ['queued', 'queued']);
  const last = invoke('three', true);
  await nextFrame(live.ws, (f) => f.type === 'queued' && f.items.length === 3);
  await fetch(`${live.base}/questions/${encodeURIComponent(question.id)}`, { method: 'POST', body: JSON.stringify({ choice: 'Pollard' }) });
  assert.equal((await last).status, 'done');
  const turn = calls.find((users) => users.some((u) => u.includes('one')));
  assert.ok(turn?.some((u) => u.includes('two')) && turn.some((u) => u.includes('three')), `the turn that took "one" also took the rest: ${JSON.stringify(calls)}`);
  assert.equal(calls.length, 3, 'the tool call, its answer, and one turn for all three follow-ups');
  assert.deepEqual(await live.session.queued(), []);
});

test('a follow-up sent during a run is queued on the server: a reload sees it, the cross withdraws it, Send now steers it', async (t) => {
  const live = await openLive({
    dir: dirs.make('quack-live-'),
    responses: [fauxAssistantMessage(fauxToolCall('escalate', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('A'), fauxAssistantMessage('B'), fauxAssistantMessage('C')],
    extensions: [defineExtension({ name: 'demo', tools: [escalateTool(['Pollard'])] })],
  });
  t.after(() => live.stop());

  const asked = nextFrame(live.ws, (f) => f.type === 'standing' && f.questions.length === 1);
  await fetch(`${live.base}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'go' }) });
  const [question] = (await asked).questions;

  const queued = (w: WebSocket, texts: string[]) => nextFrame(w, (f) => f.type === 'queued' && JSON.stringify(f.items.map((i) => i.text)) === JSON.stringify(texts));
  const first = queued(live.ws, ['later']);
  live.ws.send(JSON.stringify({ type: 'input', input: 'later', whenBusy: 'followUp' }));
  const [item] = (await first).items;

  // A reload is a new socket: its first frames already carry the queue.
  const again = live.openWs();
  assert.deepEqual((await queued(again, ['later'])).items, [item]);
  again.close();

  const gone = queued(live.ws, []);
  live.ws.send(JSON.stringify({ type: 'withdraw', id: item.id }));
  await gone;

  const second = queued(live.ws, ['now please']);
  live.ws.send(JSON.stringify({ type: 'input', input: 'now please', whenBusy: 'followUp' }));
  const [promoted] = (await second).items;
  const steered = queued(live.ws, []);
  live.ws.send(JSON.stringify({ type: 'steer', id: promoted.id }));
  await steered;

  const ended = nextFrame(live.ws, runEnded());
  await fetch(`${live.base}/questions/${encodeURIComponent(question.id)}`, { method: 'POST', body: JSON.stringify({ choice: 'Pollard', by: 'jf' }) });
  await ended;
  const reloaded = live.openWs();
  const text = JSON.stringify((await nextFrame(reloaded, (f) => f.type === 'view' && f.items)).items);
  reloaded.close();
  assert.match(text, /now please/);
  assert.doesNotMatch(text, /later/);
});

test('steer_all sends every queued follow-up together at the next tool boundary and withdraw_all clears the whole queue', async (t) => {
  const calls: string[][] = [];
  const answer = (text: string) => (context: { messages: Array<{ role: string; content: unknown }> }) => {
    calls.push(userTexts(context));
    return text === 'tool' ? fauxAssistantMessage(fauxToolCall('escalate', {}), { stopReason: 'toolUse' }) : fauxAssistantMessage(text);
  };
  const live = await openLive({
    dir: dirs.make('quack-live-'),
    responses: ['tool', 'after-steer', 'tool', 'done'].map(answer) as never,
    extensions: [defineExtension({ name: 'demo', tools: [escalateTool(['Pollard'])] })],
  });
  t.after(() => live.stop());

  const asked = nextFrame(live.ws, (f) => f.type === 'standing' && f.questions.length === 1);
  const invoke = (input: string, extra: Record<string, unknown> = {}) =>
    fetch(`${live.base}/invocations`, { method: 'POST', body: JSON.stringify({ input, whenBusy: 'followUp', ...extra }) }).then((r) => r.json());
  await invoke('start');
  const [question] = (await asked).questions;

  const three = nextFrame(live.ws, (f) => f.type === 'queued' && f.items.length === 3);
  await invoke('alpha');
  await invoke('beta');
  await invoke('gamma');
  await three;

  const cleared = nextFrame(live.ws, (f) => f.type === 'queued' && f.items.length === 0);
  live.ws.send(JSON.stringify({ type: 'steer_all' }));
  await cleared;

  const ended = nextFrame(live.ws, runEnded());
  await fetch(`${live.base}/questions/${encodeURIComponent(question.id)}`, { method: 'POST', body: JSON.stringify({ choice: 'Pollard', by: 'jf' }) });
  await ended;

  // All three steered messages reached the model in the very next step after the tool, not after the turn ended.
  assert.equal(calls.length, 2, `steered all three at postTools without waiting for end of turn: ${JSON.stringify(calls)}`);
  assert.ok(calls[1]!.some((u) => u.includes('alpha')) && calls[1]!.some((u) => u.includes('beta')) && calls[1]!.some((u) => u.includes('gamma')));

  // Now verify withdraw_all drops every queued follow-up without sending any of them.
  const asked2 = nextFrame(live.ws, (f) => f.type === 'standing' && f.questions.length === 1);
  await invoke('start2');
  const [q2] = (await asked2).questions;
  const two = nextFrame(live.ws, (f) => f.type === 'queued' && f.items.length === 2);
  await invoke('drop-1');
  await invoke('drop-2');
  await two;

  const empty = nextFrame(live.ws, (f) => f.type === 'queued' && f.items.length === 0);
  live.ws.send(JSON.stringify({ type: 'withdraw_all' }));
  await empty;

  const ended2 = nextFrame(live.ws, runEnded());
  await fetch(`${live.base}/questions/${encodeURIComponent(q2.id)}`, { method: 'POST', body: JSON.stringify({ choice: 'Pollard', by: 'jf' }) });
  await ended2;
  assert.equal(calls.length, 4);
  assert.ok(!calls.flat().some((u) => u.includes('drop-1') || u.includes('drop-2')));
});

test('coalesceKey replaces an unread queued follow-up with the same key while keeping distinct keys and idempotent requestIds', async (t) => {
  const live = await openLive({
    dir: dirs.make('quack-live-'),
    responses: [fauxAssistantMessage(fauxToolCall('escalate', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('A'), fauxAssistantMessage('B')],
    extensions: [defineExtension({ name: 'demo', tools: [escalateTool(['Pollard'])] })],
  });
  t.after(() => live.stop());

  const asked = nextFrame(live.ws, (f) => f.type === 'standing' && f.questions.length === 1);
  const invoke = (input: string, extra: Record<string, unknown> = {}) =>
    fetch(`${live.base}/invocations`, { method: 'POST', body: JSON.stringify({ input, whenBusy: 'followUp', ...extra }) }).then((r) => r.json());
  await invoke('go');
  const [question] = (await asked).questions;

  const first = await invoke('mergeability: checks_failed', { requestId: 'r-1', coalesceKey: 'mergeability:o/r#1' });
  const retry = await invoke('mergeability: checks_failed', { requestId: 'r-1', coalesceKey: 'mergeability:o/r#1' });
  assert.equal(retry.submissionId, first.submissionId, 'idempotent retry keeps the same submission');

  await invoke('mergeability: ready', { requestId: 'r-2', coalesceKey: 'mergeability:o/r#1' });
  await invoke('review comment', { requestId: 'r-3', coalesceKey: 'comment:o/r#1' });

  const items = await live.session.queued();
  assert.deepEqual(items.map((i) => i.text), ['mergeability: ready', 'review comment']);

  const ended = nextFrame(live.ws, runEnded());
  await fetch(`${live.base}/questions/${encodeURIComponent(question.id)}`, { method: 'POST', body: JSON.stringify({ choice: 'Pollard', by: 'jf' }) });
  await ended;
});
