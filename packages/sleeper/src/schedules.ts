import type { SleeperClient, SleeperLeague, SleeperState } from './ports.ts';

/** `url` is a base URL that `fetch` resolves to the automations app, whose routes are `/` and `/<id>`. */
export type ScheduleConfig = { url: string; fetch?: typeof fetch };

/** One job's registration: a single run at `at`, useful until `deadline`, or a cron in `tz`. */
export type ScheduleDef = { id: string; workflow: string; sessionKey: string; input: object } & ({ at: number; deadline: number } | { cron: string; tz: string });

/** Returns the active NFL state and league when both are still in play, or null outside the NFL regular season or after the league completes. */
export async function activeRegularWeek(
  client: SleeperClient,
  leagueId: string,
): Promise<{ state: SleeperState; league: SleeperLeague } | null> {
  const state = await client.state();
  if (state.season_type !== 'regular') return null;
  const league = await client.league(leagueId);
  if (league.status === 'complete') return null;
  return { state, league };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Registers a run with the automations service; re-registering an id replaces it, so it is safe to repeat. Returns the id. */
export async function registerSchedule(config: ScheduleConfig, def: ScheduleDef): Promise<string> {
  const { id, workflow, sessionKey, input } = def;
  const when = 'at' in def ? { times: [iso(def.at)], deadline: iso(def.deadline) } : { cron: def.cron, tz: def.tz };
  const res = await (config.fetch ?? fetch)(`${config.url}/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ workflow, sessionKey, input: JSON.stringify(input), ...when }) });
  if (!res.ok) throw new Error(`automations: registering ${id} returned ${res.status}`);
  return id;
}

/** Deletes a registration; 404 means it is already gone. */
export async function removeSchedule(config: ScheduleConfig, id: string): Promise<void> {
  const res = await (config.fetch ?? fetch)(`${config.url}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw new Error(`automations: removing ${id} returned ${res.status}`);
}
