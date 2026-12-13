import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { decide, gated, person } from '@quack/sdk';
import { createSessionServer, openSession } from '@quack/session';
import { drive, type Answered, type Policy } from '../src/index.ts';

const ask = defineTool({
  name: 'ask', description: 'Ask the person', parameters: obj({}, { open: true }), replay: 'safe',
  execute: async (_a, api, c) => {
    const d = await decide(api, { name: 'color', question: 'Which color?', options: ['red', 'blue'], suggested: 1 }, [person()], c);
    return { output: [{ type: 'text', text: `color ${d?.choice}` }] };
  },
});
const propose = gated(defineTool({ name: 'propose', description: 'Propose the draft', parameters: obj({}, { open: true }), execute: async () => ({ output: [{ type: 'text', text: 'proposed' }] }) }));

/** A live session on a scripted model behind its HTTP server, as a replay's runtime serves it; `seen` is the last message of each model call. */
async function served(t: TestContext, script: string[]) {
  const seen: string[] = [];
  const step = (s: string) => (context: { messages: unknown[] }) => {
    seen.push(JSON.stringify(context.messages.at(-1)));
    return s.startsWith('call ') ? fauxAssistantMessage(fauxToolCall(s.slice(5), {}), { stopReason: 'toolUse' }) : fauxAssistantMessage(s);
  };
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(script.map(step) as never);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir: await mkdtemp(join(tmpdir(), 'quack-asks-')), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'demo', tools: [ask, propose] })] } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(async () => (await server.shutdown(), await session.close()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

// The largest delay a timer takes: these runs end when the session settles, never at a wall-clock deadline.
const NO_DEADLINE = 2 ** 31 - 1;
const run = async (url: string, inputs: string[], policy: Policy) => {
  const log: Answered[] = [];
  return { stopped: await drive({ url }, inputs, policy, log, Date.now() + NO_DEADLINE, undefined, 0), log };
};

test('questions take a recorded answer that fits, else the suggested option; approvals are approved, then rejected with the reason, and the next input waits for the run to settle', async (t) => {
  const s = await served(t, ['call ask', 'call ask', 'call propose', 'First done.', 'call propose', 'call propose', 'never']);
  const { stopped, log } = await run(s.url, ['Draft it.', 'Change it.'], { answers: ['red', 'green'], verdicts: ['approve', { reject: 'Name the caller.' }] });
  assert.deepEqual(log.map((a) => `${a.ask} ${a.about}: ${a.answer}`), [
    'question Which color?: red',
    'question Which color?: blue',
    'approval propose: approve',
    'approval propose: reject: Name the caller.',
    'approval propose: stop',
  ], 'green is no option, so the second question takes the suggested blue; the third proposal has no verdict left');
  assert.equal(stopped, true);
  assert.match(s.seen[1], /color red/);
  assert.match(s.seen[3], /proposed/);
  assert.match(s.seen[4], /Change it\./, 'the second input reached the model after the first run answered');
  assert.match(s.seen[5], /Rejected by \w+: Name the caller\./);
  assert.equal(s.seen.length, 6, 'the stopped run is not answered further');
});

test('with no verdicts the replay stops at the first proposal, and later inputs are not sent', async (t) => {
  const s = await served(t, ['call propose', 'never']);
  const { stopped, log } = await run(s.url, ['Draft it.', 'Change it.'], {});
  assert.deepEqual([stopped, log], [true, [{ ask: 'approval', about: 'propose', answer: 'stop' }]]);
  assert.equal(s.seen.length, 1);
});

test('an agent that asks nothing runs every input to the end', async (t) => {
  const s = await served(t, ['One.', 'Two.']);
  assert.deepEqual(await run(s.url, ['a', 'b'], { verdicts: ['stop'] }), { stopped: false, log: [] });
  assert.match(s.seen[1], /"b"/);
});
