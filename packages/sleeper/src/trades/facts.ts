import type { SleeperClient } from '../client.ts';
import { contextLines, fetchWeekBundle } from '../context.ts';
import { ownerTeam, POSITIONS, ptsKey, UNAVAILABLE, type LineupInput } from '../lineup/facts.ts';
import { fits, lineupSlots } from '../lineup/slots.ts';
import type { LeagueSnap, MarketFetch, MarketMap, SleeperPlayers, SleeperRoster, SleeperUser } from '../ports.ts';
import { leagueActivity, pickMarket, scanRosterMovers, type TeamActivity } from '../signals.ts';
import { byeWeeks, COVER, seasonStats, STREAMED, teamNeeds, valued, worth, type Bye, type Valued } from '../waivers/facts.ts';

export type TPlayer = Valued & { role: 'starter' | 'bench' | 'ir' };
export type Stance = 'contender' | 'rebuilder';
/** One team as the trade jobs see it: standing, what it lacks and what it can spare. `surplus` is player ids. */
export type Side = {
  rosterId: number;
  team: string;
  owner: string;
  record: string;
  rank: number;
  stance: Stance;
  needs: Record<string, number>;
  byes: Bye[];
  surplus: string[];
  players: Record<string, TPlayer>;
};

/** What the trade finder computed in code and the model reasons over; the rubric's gates check the card against it. */
export type TradeFacts = {
  league: string;
  week: number;
  team: string;
  teams: number;
  playoffTeams: number;
  mine: Side;
  /** Every other team. */
  partners: Side[];
  /** Per player the prompt shows (your roster and partner surplus), one line of recent form, usage, market rank and playoff schedule. */
  context: Record<string, string>;
  /** League trade deadline week (0 or null when none). */
  tradeDeadline?: number | null;
  /** Consensus ROS market values (FantasyCalc) for shown players. */
  market?: MarketMap;
  /** Recent trade activity per roster from league transactions. */
  activity?: Record<number, TeamActivity>;
  /** Buy-low / sell-high usage divergence notes by player id. */
  movers?: Record<string, string>;
};

export type FinderInput = LineupInput;
export type TradeDeps = { client: SleeperClient; market?: MarketFetch };

// Kickers and defenses are streamed, not traded.
export const TRADEABLE = POSITIONS.filter((p) => !STREAMED.has(p));
const byWorth = (a: Valued, b: Valued) => (worth(b) ?? 0) - (worth(a) ?? 0) || a.id.localeCompare(b.id);

/** Healthy players left once each position keeps its starting slots plus one skill-position cover, by worth so a starter on bye is kept. */
function surplusOf(players: Valued[], slots: string[]): string[] {
  const healthy = players.filter((p) => !UNAVAILABLE.has(p.inj ?? ''));
  return TRADEABLE.flatMap((pos) => {
    const keep = slots.filter((s) => s === pos).length + (COVER[pos] ?? 0);
    return healthy.filter((p) => p.pos === pos).sort(byWorth).slice(keep).map((p) => p.id);
  });
}

const points = (r: SleeperRoster) => (r.settings?.fpts ?? 0) + (r.settings?.fpts_decimal ?? 0) / 100;
const recordOf = (r: SleeperRoster) => `${r.settings?.wins ?? 0}-${r.settings?.losses ?? 0}${r.settings?.ties ? `-${r.settings.ties}` : ''}`;

/** Roster id to 1-based standing: wins, then points for. */
function standings(rosters: SleeperRoster[]): Map<number, number> {
  const order = [...rosters].sort((a, b) => (b.settings?.wins ?? 0) - (a.settings?.wins ?? 0) || points(b) - points(a) || a.roster_id - b.roster_id);
  return new Map(order.map((r, i) => [r.roster_id, i + 1]));
}

type Ctx = { users: SleeperUser[]; slots: string[]; positions: string[]; week: number; ranks: Map<number, number>; playoffTeams: number; dump: SleeperPlayers; wp: (id: string) => Valued };

function sideOf(r: SleeperRoster, c: Ctx): Side {
  const user = c.users.find((u) => u.user_id === r.owner_id);
  const off = new Set<string>([...(r.reserve ?? []), ...(r.taxi ?? [])]);
  const starters = new Set<string>(r.starters ?? []);
  const ids: string[] = (r.players ?? []).filter((id) => c.dump[id]);
  const players = Object.fromEntries(ids.map((id) => [id, { ...c.wp(id), role: off.has(id) ? 'ir' : starters.has(id) ? 'starter' : 'bench' } as TPlayer]));
  const active = Object.values(players).filter((p) => p.role !== 'ir');
  const rank = c.ranks.get(r.roster_id)!;
  return {
    rosterId: r.roster_id,
    team: user?.metadata?.team_name ?? user?.display_name ?? `roster ${r.roster_id}`,
    owner: user?.display_name ?? `roster ${r.roster_id}`,
    record: recordOf(r),
    rank,
    stance: rank <= c.playoffTeams ? 'contender' : 'rebuilder',
    ...teamNeeds(active, c.slots, c.positions, c.week),
    surplus: surplusOf(active, c.slots),
    players,
  };
}

export async function buildTradeFacts(deps: TradeDeps, snap: LeagueSnap, input: FinderInput): Promise<TradeFacts> {
  const { league, users, rosters } = snap.data;
  const { user, roster } = ownerTeam(snap, input.owner);
  const [{ dump, proj, schedule, recent, rawMarket }, stats, activity] = await Promise.all([
    fetchWeekBundle(deps, league, input.week),
    seasonStats(deps.client, league.season ?? ''),
    leagueActivity(deps.client, input.league, input.week),
  ]);
  const byes = byeWeeks(schedule);
  const key = ptsKey(league.scoring_settings?.rec);
  const slots = lineupSlots(league.roster_positions ?? []);
  const playoffTeams = league.settings?.playoff_teams ?? Math.ceil(rosters.length / 2);
  const ctx: Ctx = { users, slots, positions: POSITIONS.filter((p) => slots.some((s) => fits(s, p))), week: input.week, ranks: standings(rosters), playoffTeams, dump, wp: (id) => valued(id, dump, proj, key, byes, stats) };
  const sides: Side[] = rosters.map((r) => sideOf(r, ctx));
  const mine = sides.find((s) => s.rosterId === roster.roster_id)!;
  const partners = sides.filter((s) => s !== mine);
  const shownIds = [...Object.keys(mine.players), ...partners.flatMap((p) => p.surplus)];
  const market = pickMarket(rawMarket, shownIds);
  const playoffStart = Number(league.settings?.playoff_week_start ?? 15);
  const context = contextLines(shownIds, { dump, schedule, key, week: input.week, recent, brief: true, market, playoffStart });
  const movers = Object.fromEntries(
    scanRosterMovers(shownIds, recent.weeks, dump, key)
      .filter((m) => m.direction === 'buy_low' || m.direction === 'sell_high')
      .map((m) => [m.playerId, m.summary]),
  );
  const tradeDeadline = Number(league.settings?.trade_deadline ?? 0) || null;
  return {
    league: input.league, week: input.week, team: user.metadata?.team_name ?? user.display_name, teams: rosters.length, playoffTeams, mine, partners, context,
    ...(tradeDeadline !== null && { tradeDeadline }),
    ...(Object.keys(market).length && { market }),
    ...(Object.keys(activity).length && { activity }),
    ...(Object.keys(movers).length && { movers }),
  };
}

/** The players a finder deal can name: your active tradeable players and every partner's surplus. */
export const dealable = (f: TradeFacts): TPlayer[] => [
  ...Object.values(f.mine.players).filter((p) => p.role !== 'ir' && TRADEABLE.includes(p.pos)),
  ...f.partners.flatMap((s) => s.surplus.map((id) => s.players[id])),
];
