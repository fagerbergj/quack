import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, type FauxResponseStep } from '@earendil-works/pi-ai';
import { tempDirs } from '@quack/sdk/testing';
import { idleCompactionBudget } from '../src/idle-compact.ts';
import type { AgentSpec } from '../src/index.ts';
import { fauxSession, SessionClock } from './helpers.ts';

const dirs = tempDirs();
const root = dirs.make('quack-idle-compact-');
after(() => dirs.cleanup());

const HOUR = 3_600_000;
const bigText = (tag: string) => `${tag} ${'detail '.repeat(800)}`;

const open = (name: string, responses: FauxResponseStep[], clock: SessionClock, compaction?: AgentSpec['compaction'], contextWindow = 100_000) =>
  fauxSession({ dir: join(root, name), responses, compaction, model: { contextWindow, maxTokens: 2048 }, now: clock.now, setTimer: clock.setTimer });

test('idle compaction waits for threshold and idle window, slides on activity, preserves full export, and does not loop', async () => {
  const clock = new SessionClock();
  const { session, faux } = await open(
    'compacts',
    [fauxAssistantMessage('short answer'), fauxAssistantMessage(bigText('reply-2')), fauxAssistantMessage('short follow-up'), fauxAssistantMessage('## Goal\nSummarized earlier turns cleanly.')],
    clock,
    { idle: { enabled: true, threshold: 0.02 } },
  );
  try {
    await session.submit('short opening question', 'r0', true);
    await clock.settle();
    assert.equal((await session.standing()).wakeAt, undefined, 'below threshold schedules no idle wake');

    await session.submit(bigText('turn-2'), 'r1', true);
    await clock.settle();
    assert.equal((await session.standing()).wakeAt, clock.t + HOUR, 'above threshold exposes wakeAt for distributor');

    await clock.advance(30 * 60_000);
    assert.equal(faux.state.callCount, 2);
    await session.submit('quick follow-up before idle fires', 'r2', true);
    await clock.settle();
    assert.equal((await session.standing()).wakeAt, clock.t + HOUR, 'activity slides wakeAt forward');

    await clock.advance(45 * 60_000);
    assert.equal(faux.state.callCount, 3, 'did not compact before slid deadline');

    await clock.advance(15 * 60_000);
    assert.equal(faux.state.callCount, 4, 'compaction summarized once');

    assert.equal((await session.root.context(BACKGROUND_CONTEXT)).head?.kind, 'pi.compaction', 'active context now starts at compaction summary');
    assert.equal((await session.standing()).wakeAt, undefined, 'no further wake scheduled after compacting');

    const exported = await session.transcript();
    assert.ok(exported.some((e) => e.kind === 'pi.user' && JSON.stringify(e.model).includes('short opening question')));
    assert.ok(exported.some((e) => e.kind === 'pi.user' && JSON.stringify(e.model).includes('turn-2')));

    await clock.advance(2 * HOUR);
    assert.equal(faux.state.callCount, 4);
  } finally {
    await session.close();
  }
});

test('a reopened session past its idle window compacts automatically on wake', async () => {
  const clock = new SessionClock();
  const first = await open('reopen', [fauxAssistantMessage(bigText('a1')), fauxAssistantMessage(bigText('a2'))], clock, { idle: { enabled: true, threshold: 0.02 } });
  await first.session.submit(bigText('u1'), 'r1', true);
  await first.session.submit(bigText('u2'), 'r2', true);
  await clock.settle();
  assert.ok((await first.session.standing()).wakeAt !== undefined);
  await first.session.close();

  clock.t += HOUR + 1_000;
  const second = await open('reopen', [fauxAssistantMessage('## Goal\nCompacted after wake.')], clock, { idle: { enabled: true, threshold: 0.02 } });
  try {
    await clock.settle();
    assert.equal(second.faux.state.callCount, 1, 'boot past dueAt triggers compaction immediately');
    assert.equal((await second.session.root.context(BACKGROUND_CONTEXT)).head?.kind, 'pi.compaction');
    assert.equal((await second.session.standing()).wakeAt, undefined);
  } finally {
    await second.session.close();
  }
});

test('idle compaction disabled never schedules wakes or compacts', async () => {
  const clock = new SessionClock();
  const { session, faux } = await open('disabled', [fauxAssistantMessage(bigText('a1')), fauxAssistantMessage(bigText('a2'))], clock, { idle: { enabled: false, threshold: 0.02 } });
  try {
    await session.submit(bigText('u1'), 'r1', true);
    await session.submit(bigText('u2'), 'r2', true);
    await clock.advance(3 * HOUR);
    assert.equal(faux.state.callCount, 2);
    assert.equal((await session.standing()).wakeAt, undefined);
  } finally {
    await session.close();
  }
});

test('idleCompactionBudget caps keepRecentTokens at pi-durable default on large windows', () => {
  assert.deepEqual(idleCompactionBudget({ idle: { enabled: true, threshold: 0.4 } }, 262_144), { thresholdTokens: 104_858, keepRecentTokens: 20_000 });
  assert.deepEqual(idleCompactionBudget({ idle: { enabled: true, threshold: 0.1 } }, 100_000), { thresholdTokens: 10_000, keepRecentTokens: 5_000 });
});

test('a failed idle compaction records attemptedTail so it does not loop across idle ticks or restarts', async () => {
  const clock = new SessionClock();
  const nonRetryableError = fauxAssistantMessage('', { stopReason: 'error', errorMessage: '400 invalid request' });
  const first = await open('failed-no-loop', [fauxAssistantMessage(bigText('a1')), fauxAssistantMessage(bigText('a2')), nonRetryableError], clock, { idle: { enabled: true, threshold: 0.02 } });
  await first.session.submit(bigText('u1'), 'r1', true);
  await first.session.submit(bigText('u2'), 'r2', true);
  await clock.settle();
  await clock.advance(HOUR);
  assert.equal(first.faux.state.callCount, 3, 'attempted compaction once');
  await clock.advance(3 * HOUR);
  assert.equal(first.faux.state.callCount, 3, 'does not retry the same tail');
  assert.equal((await first.session.standing()).wakeAt, undefined);
  await first.session.close();

  const second = await open('failed-no-loop', [fauxAssistantMessage('new reply'), fauxAssistantMessage('## Goal\nCompacted after new turn.')], clock, { idle: { enabled: true, threshold: 0.02 } });
  try {
    await clock.advance(2 * HOUR);
    assert.equal(second.faux.state.callCount, 0, 'reopen skips already-attempted tail');
    await second.session.submit('fresh activity', 'r3', true);
    await clock.settle();
    await clock.advance(HOUR);
    assert.equal(second.faux.state.callCount, 2, 'new tail compacts normally');
    assert.equal((await second.session.root.context(BACKGROUND_CONTEXT)).head?.kind, 'pi.compaction');
  } finally {
    await second.session.close();
  }
});
