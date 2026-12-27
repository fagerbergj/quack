import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseStep } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { failedRows, Failures, retryEngineBusy } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { agentSpec, MODEL_OUTAGE_HOURS, openSession, outageHoursOf, parseDefinition, parseDeployment } from '../src/index.ts';
import { fauxSession, SessionClock } from './helpers.ts';

const dirs = tempDirs();
const root = dirs.make('quack-outage-');
after(() => dirs.cleanup());

const refused = () => fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Connection error.' });
const noRoute = () => fauxAssistantMessage('', { stopReason: 'error', errorMessage: '502 peer proxy error: dial tcp 10.0.0.2:11436: connect: no route to host' });
const OUTAGE = [...Array.from({ length: 8 }, refused), ...Array.from({ length: 8 }, noRoute)];
const HOUR = 3_600_000;

async function open(name: string, responses: FauxResponseStep[], clock: SessionClock, outageHours: number | null = MODEL_OUTAGE_HOURS, turnCeiling?: number, wrap = true) {
  const { session, faux, provider } = await fauxSession({
    dir: join(root, name),
    responses,
    wrapProvider: wrap ? retryEngineBusy : undefined,
    now: clock.now,
    setTimer: clock.setTimer,
    ...(outageHours !== null && { outageHours }),
    turnCeiling,
  });
  const said = async (text: string) => (await session.messages(10)).some((x) => x.role === 'assistant' && x.text === text);
  const rows = async () => failedRows(await session.harness.snapshot(Failures, session.root.id, BACKGROUND_CONTEXT));
  return { session, faux, provider, said, rows };
}

test('a model refusing connections for far longer than five minutes parks the run as waiting, then it answers and the queued input runs', async () => {
  const clock = new SessionClock();
  const { session, faux, provider, said, rows } = await open('recovers', [...OUTAGE, fauxAssistantMessage('Paris'), fauxAssistantMessage('Rome')], clock);
  await session.submit('Capital of France?', 'q1');
  assert.ok(await clock.until(async () => faux.state.callCount >= 3, HOUR));
  const parked = (await session.standing()).waiting;
  assert.deepEqual([parked?.provider, parked?.ahead, parked?.error], [provider, 0, 'Connection error.']);
  assert.match(String((await session.standing()).note), new RegExp(`^Waiting to retry ${provider}: Connection error\\.$`));
  await session.submit('Capital of Italy?', 'q2', false, 'followUp');
  assert.ok(await clock.until(() => said('Rome'), 2 * HOUR), 'the outage ends and both inputs are answered with no new message');
  assert.ok(await said('Paris'));
  assert.equal(faux.state.callCount, OUTAGE.length + 2);
  assert.equal((await session.standing()).waiting, null);
  assert.deepEqual(await rows(), []);
  await session.close();
});

test('an endpoint still failing past the outage window ends the run with an error naming it and how long it retried; the wait shows the error cut short', async () => {
  const clock = new SessionClock();
  const body = `502 Bad Gateway: ${'<html>'.repeat(200)}`;
  const { session, provider, rows } = await open('ceiling', Array.from({ length: 40 }, () => fauxAssistantMessage('', { stopReason: 'error', errorMessage: body })), clock, 0.5);
  await session.submit('hi', 'q');
  assert.ok(await clock.until(async () => (await session.standing()).waiting !== null, HOUR));
  assert.equal((await session.standing()).waiting?.error, `${body.slice(0, 200)}…`);
  assert.ok(await clock.until(async () => (await rows()).length > 0, 2 * HOUR));
  assert.equal((await rows())[0].error, `The run retried ${provider} for 29 min without an answer, so it ended. Run it again once ${provider} answers. Last error: ${body}`);
  assert.equal((await session.standing()).waiting, null);
  await session.close();
});

test('a 400 fails at once under the outage policy, with no backoff', async () => {
  const clock = new SessionClock();
  const { session, faux } = await open('bad-request', [fauxAssistantMessage('', { stopReason: 'error', errorMessage: '400 invalid request' }), fauxAssistantMessage('never')], clock);
  const r = await session.submit('hi', 'q', true);
  assert.deepEqual([r.status, (r as { reason?: string }).reason, faux.state.callCount], ['unanswered', 'model_error', 1]);
  await session.close();
});

test('a stop during a park ends the run, tries the model no more and clears the wait', async () => {
  const clock = new SessionClock();
  const { session, faux } = await open('stopped', [...OUTAGE, fauxAssistantMessage('never')], clock);
  const sent = await session.submit('hi', 'q');
  assert.ok(await clock.until(async () => faux.state.callCount >= 12, HOUR), 'parked past the old budget');
  const calls = faux.state.callCount;
  const stopped = await session.abort('service');
  assert.deepEqual(stopped.aborted, [sent.submissionId]);
  assert.equal((await session.standing()).waiting, null);
  await clock.advance(HOUR);
  assert.equal(faux.state.callCount, calls);
  await session.close();
});

test('a session reopened while parked is still waiting, and answers once the model is back', async () => {
  const clock = new SessionClock();
  const first = await open('restart', OUTAGE, clock);
  await first.session.submit('Capital of France?', 'q');
  assert.ok(await clock.until(async () => first.faux.state.callCount >= 12, HOUR), 'parked past the old budget');
  await first.session.close();
  const again = await open('restart', [fauxAssistantMessage('Paris')], clock);
  assert.equal((await again.session.standing()).waiting?.provider, again.provider);
  assert.ok(await clock.until(() => again.said('Paris'), HOUR));
  assert.equal(again.faux.state.callCount, 1);
  await again.session.close();
});

test('failed tries are not model turns: a long park does not trip the run ceiling', async () => {
  const clock = new SessionClock();
  const { session, said, rows } = await open('ceiling-turns', [...OUTAGE, fauxAssistantMessage('Paris')], clock, MODEL_OUTAGE_HOURS, 3);
  await session.submit('Capital of France?', 'q');
  assert.ok(await clock.until(() => said('Paris'), 2 * HOUR));
  assert.deepEqual(await rows(), []);
  await session.close();
});

test('a session opened with no outage window, as an eval harness opens one, keeps the few-minute budget and fails fast', async () => {
  const clock = new SessionClock();
  const { session, faux, rows } = await open('no-window', [...OUTAGE, fauxAssistantMessage('never')], clock, null, undefined, false);
  await session.submit('hi', 'q');
  assert.ok(await clock.until(async () => (await rows()).length > 0, 10 * 60_000), 'ended within ten minutes of outage');
  assert.equal(faux.state.callCount, 10, 'the first call and nine retries');
  await session.close();
});

test('a runtime takes QUACK_MODEL_OUTAGE_HOURS over the deployment window, and the deployment window over six hours', () => {
  assert.equal(outageHoursOf({}, {}), MODEL_OUTAGE_HOURS);
  assert.equal(outageHoursOf({ modelOutageHours: 2 }, {}), 2);
  assert.equal(outageHoursOf({ modelOutageHours: 2 }, { QUACK_MODEL_OUTAGE_HOURS: '0.1' }), 0.1);
  for (const bad of ['0', 'six', 'Infinity']) assert.throws(() => outageHoursOf({}, { QUACK_MODEL_OUTAGE_HOURS: bad }), /QUACK_MODEL_OUTAGE_HOURS must be/);
});

test('a session whose own pick is on another provider than its agent\'s waits on, and names, the picked provider', async () => {
  const clock = new SessionClock();
  const [agentSide, picked] = [fauxProvider({ provider: 'agent-side', models: [{ id: 'a' }] }), fauxProvider({ provider: 'picked', models: [{ id: 'p' }] })];
  picked.setResponses([...OUTAGE, fauxAssistantMessage('Paris')]);
  const models = createModels();
  for (const f of [agentSide, picked]) models.setProvider(retryEngineBusy(f.provider));
  const deployment = parseDeployment({ providers: { 'agent-side': { baseUrl: 'http://a/v1', models: { a: { contextWindow: 4096 } } }, picked: { baseUrl: 'http://p/v1', models: { p: { contextWindow: 4096 } } } } });
  const def = parseDefinition({ name: 'x', version: 1, model: 'agent-side/a', extensions: {} }, deployment, {}, undefined, { session: 'picked/p' });
  const spec = await agentSpec(def, {});
  const session = await openSession({ dir: join(root, 'picked'), models, agent: spec, now: clock.now, setTimer: clock.setTimer, outageHours: MODEL_OUTAGE_HOURS });
  await session.submit('Capital of France?', 'q1');
  assert.ok(await clock.until(async () => picked.state.callCount >= 3, HOUR));
  assert.equal((await session.standing()).waiting?.provider, 'picked');
  assert.equal(agentSide.state.callCount, 0, 'the agent\'s own provider is never called');
  assert.ok(await clock.until(async () => (await session.messages(10)).some((m) => m.text === 'Paris'), 2 * HOUR));
  await session.close();
});
