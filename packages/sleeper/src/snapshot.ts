import type { SleeperClient } from './client.ts';
import type { SleeperPlayer, SnapshotPlayer } from './ports.ts';
import type { Store } from './store.ts';

/** Calendar date in the league's clock (America/New_York), so one snapshot a day follows the owners' day, not UTC. */
export const leagueDate = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(at);

// The slice of a rostered player that day-to-day trends diff; the full dump is too large to keep daily.
const sliver = (p: SleeperPlayer): SnapshotPlayer => ({ name: [p.first_name, p.last_name].filter(Boolean).join(' '), team: p.team ?? null, position: p.position ?? null, injury: p.injury_status ?? null, depth: p.depth_chart_order ?? null });

export async function buildSnapshot(client: SleeperClient, league: string) {
  const [state, info, users, rosters, dump] = await Promise.all([client.state(), client.league(league), client.users(league), client.rosters(league), client.players()]);
  const matchups = await client.matchups(league, state.week);
  const rostered = new Set<string>(rosters.flatMap((r) => r.players ?? []));
  const players = Object.fromEntries([...rostered].filter((id) => dump[id]).map((id) => [id, sliver(dump[id])]));
  return { league: info, state, users, rosters, matchups, players };
}

/** The league as it is now, read through the client's TTL cache: jobs decide on this, never on the day's stored snapshot, which exists for trend diffs. Shaped like a snapshot row. */
export async function liveLeague(client: SleeperClient, league: string) {
  const [state, info, users, rosters] = await Promise.all([client.state(), client.league(league), client.users(league), client.rosters(league)]);
  return { data: { state, league: info, users, rosters } };
}

/** Takes today's snapshot unless one is stored; returns the stored row either way. */
export async function takeSnapshot(client: SleeperClient, store: Store, league: string, at: Date) {
  const date = leagueDate(at);
  const have = store.snapshot(league, date);
  if (have) return have;
  store.saveSnapshot(league, date, at.toISOString(), await buildSnapshot(client, league));
  return store.snapshot(league, date)!;
}
