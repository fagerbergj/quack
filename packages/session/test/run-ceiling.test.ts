import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { num, obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { failedRows, Failures } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { fauxSession } from './helpers.ts';

const dirs = tempDirs();
const root = dirs.make('quack-ceiling-');
after(() => dirs.cleanup());

const step = (n: number) => (_c: unknown) => fauxAssistantMessage(fauxToolCall('probe', { n }), { stopReason: 'toolUse' });

const open = (name: string, turnCeiling: number | undefined, responses: FauxResponseStep[]) => {
  const probe = defineTool({ name: 'probe', description: 'Looks something up', parameters: obj({ n: num() }, { open: true }), execute: async (a) => ({ output: [{ type: 'text', text: `result ${a.n}` }] }) });
  return fauxSession({ dir: join(root, name), turnCeiling, responses, extensions: [defineExtension({ name: 'probe', tools: [probe] })] });
};

const failures = async (session: Awaited<ReturnType<typeof open>>['session']) => failedRows(await session.harness.snapshot(Failures, session.root.id, BACKGROUND_CONTEXT));

test('a run past its turn ceiling is ended and recorded as a failure the session shows', async () => {
  const { session, faux } = await open('over', 5, [...Array.from({ length: 50 }, (_, i) => step(i)), fauxAssistantMessage('never')]);
  const done = await session.submit('go', 'over', true);
  assert.notEqual(done.status, 'done', 'the run did not finish normally');
  assert.ok(faux.state.callCount <= 7, `stopped near the ceiling, not after ${faux.state.callCount} requests`);
  const [row] = await failures(session);
  assert.equal(row.step, 'runaway');
  assert.match(row.error, /more than 5 model turns/);
  await session.close();
});

test('a run within the ceiling is untouched, and a later run clears an earlier ceiling failure', async () => {
  const { session, faux } = await open('within', 3, Array.from({ length: 10 }, (_, i) => step(i)));
  await session.submit('go', 'within-1', true);
  assert.equal((await failures(session)).length, 1);
  faux.setResponses([step(100), fauxAssistantMessage('Done.')]);
  const again = await session.submit('again', 'within-2', true);
  assert.equal(again.status === 'done' && again.answer, 'Done.');
  assert.deepEqual(await failures(session), []);
  await session.close();
});
