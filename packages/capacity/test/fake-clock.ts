import { createFakeClock } from '@quack/sdk/testing';
import type { Clock } from '../src/index.ts';

type Timer = { at: number; fn: () => void };

// Deterministic manual clock: time advances only via advance(), firing due timers in order.
export class FakeClock implements Clock {
  #clock = createFakeClock(1_000_000);
  #timers = new Set<Timer>();

  get t() { return this.#clock.now(); }
  set t(ms: number) { this.#clock.set(ms); }

  now = () => this.#clock.now();

  setTimer = (fn: () => void, ms: number) => {
    const entry: Timer = { at: this.#clock.now() + ms, fn };
    this.#timers.add(entry);
    return () => { this.#timers.delete(entry); };
  };

  reset() { this.#timers.clear(); }

  async settle() {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  }

  async advance(ms: number) {
    const target = this.#clock.now() + ms;
    while (true) {
      let due: Timer | undefined;
      for (const entry of this.#timers) {
        if (entry.at <= target && (!due || entry.at < due.at)) due = entry;
      }
      if (!due) break;
      this.#timers.delete(due);
      if (due.at > this.#clock.now()) this.#clock.set(due.at);
      due.fn();
      await this.settle();
    }
    this.#clock.set(target);
    await this.settle();
  }
}
