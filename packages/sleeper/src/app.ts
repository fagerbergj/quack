import { checkedSettings, type App, type AppContext } from '@quack/sdk';
import { createSleeperClient } from './client.ts';
import { registerLineupSchedules } from './lineup/jobs.ts';
import { registerReportSchedules } from './report/jobs.ts';
import { createSleeperService } from './service.ts';
import { settingsProblems, type SleeperSettings } from './settings.ts';
import { registerFinderSchedules } from './trades/jobs.ts';
import { registerTrendsSchedules } from './trends/jobs.ts';
import { registerWaiversSchedules } from './waivers/jobs.ts';

const REREGISTER_MS = 6 * 60 * 60_000;

/** The Sleeper app: its routes, plus the schedule registration that keeps the league's jobs current. */
export function sleeperApp(ctx: AppContext): App {
  const { settings, dbPath, distributorUrl, fetch } = ctx;
  const { owner, league, pollIntervalMs = 0 } = checkedSettings<SleeperSettings>('sleeper', settings, settingsProblems);
  const client = createSleeperClient();
  const automations = { url: distributorUrl, fetch: ctx.peerFetch('automations') };
  const emit = ctx.emit ? (ev: Parameters<NonNullable<AppContext['emit']>>[0]) => ctx.emit!(ev) : undefined;
  const service = createSleeperService({ dbPath, client, distributorUrl, owner, league, automations, fetch, emit });
  const timers: NodeJS.Timeout[] = [];
  return {
    handle: (req, res) => service.handle(req, res),
    start() {
      if (pollIntervalMs > 0) {
        const poll = () => void service.sync().catch((err) => console.error(`sleeper: sync failed: ${(err as Error).message}`));
        poll();
        timers.push(setInterval(poll, pollIntervalMs).unref());
      }
      if (!owner) return;
      // A week's lineup runs depend on its kickoffs, which Sleeper publishes near the week, so re-register every few hours (idempotent).
      const register = (fn: typeof registerLineupSchedules) => () => { void fn(automations, client, league, owner).catch((err) => console.error(`${err.message}; will retry`)); };
      for (const job of [register(registerLineupSchedules), register(registerWaiversSchedules), register(registerFinderSchedules), register(registerTrendsSchedules), register(registerReportSchedules)]) {
        job();
        timers.push(setInterval(job, REREGISTER_MS).unref());
      }
    },
    stop() {
      timers.forEach(clearInterval);
      return service.stop();
    },
  };
}
