import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseStep } from '@earendil-works/pi-ai';
import type { SetTimer } from '@earendil-works/pi-durable';
import { idleCompactionBudget } from '../src/idle-compact.ts';
import { openSession, type AgentSpec } from '../src/index.ts';

const root = await mkdtemp(join(tmpdir(), 'quack-idle-compact-'));
after(() => rm(root, { recursive: true, force: true }));

const HOUR = 3_600_000;

class Clock {
  t = 1_700_000_000_000;
  #timers: Array<{ at: number; fn: () => void }> = [];
  now = () => new Date(this.t);
  setTimer: SetTimer = (fn, ms) => {
    const timer = { at: this.t + Math.max(0, ms), fn };
    this.#timers.push(timer);
    return () => void (this.#timers = this.#timers.filter((x) => x !== timer));
  };
  async settle() {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const next = this.#timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.#timers = this.#timers.filter((x) => x !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
      await this.settle();
    }
    this.t = end;
    await this.settle();
  }
}

async function open(
  name: string,
  steps: FauxResponseStep[],
  clock: Clock,
  compaction?: AgentSpec['compaction'],
  contextWindow = 100_000,
) {
  const faux = fauxProvider({ models: [{ id: 'faux-1', contextWindow, maxTokens: 2048 }] });
  faux.setResponses(steps);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir: join(root, name),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, compaction },
    now: clock.now,
    setTimer: clock.setTimer,
  });
  return { session, faux };
}

const bigText = (tag: string) => `${tag} ${'detail '.repeat(800)}`;

test('idle compaction waits for threshold and idle window, slides on activity, preserves full export, and does not loop', async () => {
  const clock = new Clock();
  const { session, faux } = await open(
    'compacts',
    [
      fauxAssistantMessage('short answer'),
      fauxAssistantMessage(bigText('reply-2')),
      fauxAssistantMessage('short follow-up'),
      fauxAssistantMessage('## Goal\nSummarized earlier turns cleanly.'),
    ],
    clock,
    { idle: { enabled: true, threshold: 0.02 } },
    100_000,
  );
  try {
    // First turn stays well below threshold (2,000 tokens): no wake scheduled.
    await session.submit('short opening question', 'r0', true);
    await clock.settle();
    assert.equal((await session.standing()).wakeAt, undefined, 'below threshold schedules no idle wake');

    // Second turn pushes context past 2% of 100,000 (2,000 tokens).
    await session.submit(bigText('turn-2'), 'r1', true);
    await clock.settle();
    const firstWake = (await session.standing()).wakeAt;
    assert.equal(firstWake, clock.t + HOUR, 'above threshold exposes wakeAt for distributor');

    // Advance 30 min — still before idle window; a new message slides wakeAt forward.
    await clock.advance(30 * 60_000);
    assert.equal(faux.state.callCount, 2);
    await session.submit('quick follow-up before idle fires', 'r2', true);
    await clock.settle();
    assert.equal((await session.standing()).wakeAt, clock.t + HOUR, 'activity slides wakeAt forward');

    // Advance 45 min — past original deadline, still before slid deadline.
    await clock.advance(45 * 60_000);
    assert.equal(faux.state.callCount, 3, 'did not compact before slid deadline');

    // Advance remaining 15 min — idle compaction triggers via pi-durable CompactionTask.
    await clock.advance(15 * 60_000);
    assert.equal(faux.state.callCount, 4, 'compaction summarized once');

    const ctx = await session.root.context(BACKGROUND_CONTEXT);
    assert.equal(ctx.head?.kind, 'pi.compaction', 'active context now starts at compaction summary');
    assert.equal((await session.standing()).wakeAt, undefined, 'no further wake scheduled after compacting');

    // Full append-only export still keeps pre-compaction turns so memory search retains history.
    const exported = await session.transcript();
    assert.ok(exported.some((e) => e.kind === 'pi.user' && JSON.stringify(e.model).includes('short opening question')));
    assert.ok(exported.some((e) => e.kind === 'pi.user' && JSON.stringify(e.model).includes('turn-2')));

    // Advancing another 2 hours does not loop compaction.
    await clock.advance(2 * HOUR);
    assert.equal(faux.state.callCount, 4);
  } finally {
    await session.close();
  }
});

test('a reopened session past its idle window compacts automatically on wake', async () => {
  const clock = new Clock();
  const first = await open(
    'reopen',
    [fauxAssistantMessage(bigText('a1')), fauxAssistantMessage(bigText('a2'))],
    clock,
    { idle: { enabled: true, threshold: 0.02 } },
    100_000,
  );
  await first.session.submit(bigText('u1'), 'r1', true);
  await first.session.submit(bigText('u2'), 'r2', true);
  await clock.settle();
  assert.ok((await first.session.standing()).wakeAt !== undefined);
  await first.session.close();

  // Simulate distributor stopping the container and waking it 1 hour later.
  clock.t += HOUR + 1_000;
  const second = await open(
    'reopen',
    [fauxAssistantMessage('## Goal\nCompacted after wake.')],
    clock,
    { idle: { enabled: true, threshold: 0.02 } },
    100_000,
  );
  try {
    await clock.settle();
    assert.equal(second.faux.state.callCount, 1, 'boot past dueAt triggers compaction immediately');
    const ctx = await second.session.root.context(BACKGROUND_CONTEXT);
    assert.equal(ctx.head?.kind, 'pi.compaction');
    assert.equal((await second.session.standing()).wakeAt, undefined);
  } finally {
    await second.session.close();
  }
});

test('idle compaction disabled never schedules wakes or compacts', async () => {
  const clock = new Clock();
  const { session, faux } = await open(
    'disabled',
    [fauxAssistantMessage(bigText('a1')), fauxAssistantMessage(bigText('a2'))],
    clock,
    { idle: { enabled: false, threshold: 0.02 } },
    100_000,
  );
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
  assert.deepEqual(idleCompactionBudget({ idle: { enabled: true, threshold: 0.4 } }, 262_144), {
    thresholdTokens: 104_858,
    keepRecentTokens: 20_000,
  });
  assert.deepEqual(idleCompactionBudget({ idle: { enabled: true, threshold: 0.1 } }, 100_000), {
    thresholdTokens: 10_000,
    keepRecentTokens: 5_000,
  });
});

test('a failed idle compaction records attemptedTail so it does not loop across idle ticks or restarts', async () => {
  const clock = new Clock();
  const nonRetryableError = fauxAssistantMessage('', { stopReason: 'error', errorMessage: '400 invalid request' });
  const first = await open(
    'failed-no-loop',
    [fauxAssistantMessage(bigText('a1')), fauxAssistantMessage(bigText('a2')), nonRetryableError],
    clock,
    { idle: { enabled: true, threshold: 0.02 } },
    100_000,
  );
  await first.session.submit(bigText('u1'), 'r1', true);
  await first.session.submit(bigText('u2'), 'r2', true);
  await clock.settle();
  await clock.advance(HOUR);
  assert.equal(first.faux.state.callCount, 3, 'attempted compaction once');
  // Context is still above threshold after the failure, yet no further retries fire.
  await clock.advance(3 * HOUR);
  assert.equal(first.faux.state.callCount, 3, 'does not retry the same tail');
  assert.equal((await first.session.standing()).wakeAt, undefined);
  await first.session.close();

  // Reopening still remembers attemptedTail until new activity arrives.
  const second = await open(
    'failed-no-loop',
    [fauxAssistantMessage('new reply'), fauxAssistantMessage('## Goal\nCompacted after new turn.')],
    clock,
    { idle: { enabled: true, threshold: 0.02 } },
    100_000,
  );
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
