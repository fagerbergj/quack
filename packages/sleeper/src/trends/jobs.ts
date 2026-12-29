import type { SleeperClient } from '../client.ts';
import { startJob, type StartConfig } from '../jobs.ts';
import { ET } from '../lineup/jobs.ts';
import type { LineupInput } from '../lineup/facts.ts';
import { activeRegularWeek, registerSchedule, removeSchedule, type ScheduleConfig } from '../schedules.ts';

const TRENDS_WORKFLOW = 'sleeper.trends';
// The facts step takes today's snapshot itself; the default window runs to the next occurrence.
const CRON = '30 4 * * *';

/** Reruns within a week continue one session. */
export const trendsKey = (league: string, week: number) => `sleeper:${league}:${week}:trends`;
const scheduleId = (league: string) => `sleeper/trends/${league}`;

/** Registers the daily run for the current week; re-registering the id replaces it (carrying the new week's key), and outside the regular season or once the league completes it is removed. */
export async function registerTrendsSchedules(config: ScheduleConfig, client: SleeperClient, league: string, owner: string): Promise<string[]> {
  const active = await activeRegularWeek(client, league);
  const id = scheduleId(league);
  if (!active) {
    await removeSchedule(config, id);
    return [];
  }
  const { state } = active;
  const input: LineupInput = { league, week: state.week, owner };
  return [await registerSchedule(config, { id, workflow: TRENDS_WORKFLOW, cron: CRON, tz: ET, sessionKey: trendsKey(league, state.week), input })];
}

/** On-demand start: each call is its own submission under the week's session key. */
export const startTrends = (config: StartConfig, input: LineupInput) => startJob(config, TRENDS_WORKFLOW, trendsKey(input.league, input.week), input);
