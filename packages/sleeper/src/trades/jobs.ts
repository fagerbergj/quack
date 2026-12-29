import type { SleeperClient } from '../client.ts';
import { startJob, type StartConfig } from '../jobs.ts';
import { etDate } from '../lineup/jobs.ts';
import { activeRegularWeek, registerSchedule, type ScheduleConfig } from '../schedules.ts';
import { nextProcessing } from '../waivers/jobs.ts';
import type { FinderInput } from './facts.ts';

const FINDER_WORKFLOW = 'sleeper.trade-finder';
/** Waivers settle by now after they process, so the finder sees the rosters the claims produced. */
const SETTLE_MS = 2 * 60 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;

/** Reruns within a week continue one session. */
export const finderKey = (league: string, week: number) => `sleeper:${league}:${week}:trade-finder`;

/** The weekly run: once the league's next waiver processing has settled, useful until the same time a week later; null when the league sets no processing time. */
export function finderRun(now: number, settings: Parameters<typeof nextProcessing>[1] | undefined) {
  const processing = settings && nextProcessing(now, settings);
  if (!processing) return null;
  const at = processing + SETTLE_MS;
  return { at, deadline: at + WEEK_MS };
}

const pastTradeDeadline = (settings: { trade_deadline?: number } | undefined, week: number) =>
  Number(settings?.trade_deadline ?? 0) > 0 && week > Number(settings?.trade_deadline);

/** Registers the next trade-finder run; skips automatically once the league's trade deadline has passed. */
export async function registerFinderSchedules(config: ScheduleConfig, client: SleeperClient, league: string, owner: string, now: () => number = Date.now): Promise<string[]> {
  const active = await activeRegularWeek(client, league);
  if (!active) return [];
  const { week } = active.state;
  const { settings } = active.league;
  const run = pastTradeDeadline(settings, week) ? null : finderRun(now(), settings);
  if (!run) return [];
  const id = `sleeper/trade-finder/${league}/${etDate(run.at)}`;
  return [await registerSchedule(config, { id, workflow: FINDER_WORKFLOW, ...run, sessionKey: finderKey(league, week), input: { league, week, owner } satisfies FinderInput })];
}

/** On-demand start: each call is its own submission under the week's session key. */
export const startFinder = (config: StartConfig, input: FinderInput) => startJob(config, FINDER_WORKFLOW, finderKey(input.league, input.week), input);
