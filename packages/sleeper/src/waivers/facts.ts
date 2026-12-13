import { NotFound, type SleeperClient } from '../client.ts';
import { contextLines, faDepth, fetchWeekBundle, starterBar } from '../context.ts';
import { CLOSE_GAP, ownerTeam, POSITIONS, ptsKey, round2, UNAVAILABLE, type LineupInput, type NewsItem } from '../lineup/facts.ts';
import { TRENDING_LIMIT } from '../trends/facts.ts';
import { newsFor, type Searchable } from '../lineup/news.ts';
import { fits, lineupSlots } from '../lineup/slots.ts';
import type { LeagueSnap, MarketFetch, MarketMap, SleeperGame, SleeperPlayers, SleeperResearch, SleeperRoster, SleeperUser, StatMap } from '../ports.ts';
import { leagueActivity, pickMarket, scanBreakouts, type BreakoutSignal, type TeamActivity } from '../signals.ts';

export type WaiverType = 'rolling' | 'reverse_standings' | 'faab';
export type WPlayer = { id: string; name: string; pos: string; team: string | null; inj: string | null; proj: number; bye: number | null };
/** `ppg` is season points per game played in the league's scoring: the value that survives a bye, an injury or a quiet week, which `proj` does not. */
export type Valued = WPlayer & { ppg?: number };
// A player now Out or on IR may never repeat his season rate, so he is worth his week (usually nothing, so not compared).
const SEASON_RATE_VOID = new Set(['Out', 'IR']);
/** What a player is worth to compare an add with a drop: the better of his season rate and this week's projection. */
export const worth = (p: Valued): number | null =>
  p.ppg === undefined || SEASON_RATE_VOID.has(p.inj ?? '') ? p.proj || null : Math.max(p.ppg, p.proj);
/** `owned` is Sleeper's platform-wide ownership percent and `adds` its 24-hour add count, null when the player is not on the trending list: scarcity signals, not value. */
export type FreeAgent = Valued & { owned: number | null; adds: number | null };
export type Mine = Valued & { role: 'starter' | 'bench' | 'ir' };
/** `short` is how many starting slots at `pos` the bye leaves empty, so two starters sharing it make a two-slot hole. */
export type Bye = { week: number; pos: string; out: number; short: number };
/** One league-competition row: what the team lacks, what it can spend and where a bye leaves it short. */
export type TeamRow = { rosterId: number; team: string; mine: boolean; priority: number | null; faabLeft: number | null; needs: Record<string, number>; byes: Bye[] };

/** What the waivers job computed in code and the model reasons over; the rubric's gates check the card against it. */
export type WaiverFacts = {
  league: string;
  week: number;
  team: string;
  waiverType: WaiverType;
  myPriority: number | null;
  /** Null unless the league runs FAAB: Sleeper reports a budget in every league. */
  faabLeft: number | null;
  teams: number;
  table: TeamRow[];
  free: Record<string, FreeAgent>;
  /** Free-agent ids by position, best projection first. */
  buckets: Record<string, string[]>;
  /** Free agents above the ownership or trending cut: each must be a claim or passed over with a reason. */
  widely: string[];
  roster: Record<string, Mine>;
  news: Record<string, NewsItem[]>;
  /** Per free agent and roster player shown, one line of recent form, usage, market rank and matchup (`contextLines`). */
  context: Record<string, string>;
  /** Per position, free agents reaching your weakest starter's worth there, e.g. "K: 19 FA ≥ 7": how deep the pool is against your own starters. */
  depth: string[];
  /** Unrostered usage breakouts (snap surge or volume while under-owned) injected into the waiver pool. */
  breakouts?: BreakoutSignal[];
  /** Recent waiver/FAAB claim habits per roster from league transactions. */
  activity?: Record<number, TeamActivity>;
  /** Consensus ROS market values (FantasyCalc) for bucketed free agents and your roster. */
  market?: MarketMap;
};

export type WaiverDeps = { client: SleeperClient; news?: (p: Searchable, at: number) => Promise<NewsItem[]>; market?: MarketFetch };

const WAIVER_TYPES: WaiverType[] = ['rolling', 'reverse_standings', 'faab'];
/** Skill positions want one bench cover beyond their starting slots. */
export const COVER: Record<string, number> = { RB: 1, WR: 1, TE: 1 };
export const TOP_PER_POS = 5;
/** The ownership cut for a 12-team league. A smaller league leaves more owned players free, so its cut rises in proportion, never past 95. */
export const WIDE_OWNED = 40;
export const wideOwned = (teams: number) => Math.min(95, (WIDE_OWNED * 12) / Math.max(teams, 1));
/** Weeks ahead a bye still counts as inside the lead time to cover it. */
export const BYE_LEAD = 2;
/** Kickers and defenses are streamed week to week, so only this week's empty slot is a hole. */
export const STREAMED = new Set(['K', 'DEF']);

/** Each NFL team's bye: the schedule week it has no game. */
export function byeWeeks(schedule: SleeperGame[]): Map<string, number> {
  const weeks = [...new Set<number>(schedule.map((g) => g.week))];
  const playing = new Map<string, Set<number>>();
  for (const g of schedule) for (const t of [g.home, g.away]) playing.set(t, (playing.get(t) ?? new Set()).add(g.week));
  return new Map([...playing].flatMap(([t, w]): Array<[string, number]> => { const bye = weeks.find((x) => !w.has(x)); return bye === undefined ? [] : [[t, bye]]; }));
}

export function wplayer(id: string, dump: SleeperPlayers, proj: StatMap, key: string, byes: Map<string, number>): WPlayer {
  const p = dump[id] ?? {};
  const pos = p.position ?? '';
  const team: string | null = p.team ?? (pos === 'DEF' ? id : null);
  return { id, name: [p.first_name, p.last_name].filter(Boolean).join(' ') || id, pos, team, inj: p.injury_status ?? null, proj: round2(proj[id]?.[key] ?? 0), bye: (team && byes.get(team)) || null };
}

/** `wplayer` with the season rate from `stats`, when he has played. */
export function valued(id: string, dump: SleeperPlayers, proj: StatMap, key: string, byes: Map<string, number>, stats: StatMap): Valued {
  const s = stats[id];
  const val = s?.[key];
  const gp = s?.gp ?? 0;
  return { ...wplayer(id, dump, proj, key, byes), ...(gp > 0 && typeof val === 'number' && Number.isFinite(val) ? { ppg: round2(val / gp) } : {}) };
}

/** Season totals, or none before the season has any. */
export const seasonStats = (client: SleeperClient, season: string): Promise<StatMap> => client.seasonStats(season).catch((e) => { if (e instanceof NotFound) return {}; throw e; });

/** The best worth among the healthy free agents bucketed at `pos`, null when none has one. The buckets, not every free agent, so a one-game rate with no role is not the bar. */
export function replacementWorth(f: Pick<WaiverFacts, 'free' | 'buckets'>, pos: string): number | null {
  const ws = (f.buckets[pos] ?? []).map((id) => f.free[id]).filter((p) => p && !UNAVAILABLE.has(p.inj ?? '')).flatMap((p) => worth(p) ?? []);
  return ws.length ? Math.max(...ws) : null;
}

/** Worth over the best free agent at the player's own position, so players at different positions compare; null when either has no figure. */
export function overReplacement(f: Pick<WaiverFacts, 'free' | 'buckets'>, p: Valued): number | null {
  const w = worth(p);
  const r = replacementWorth(f, p.pos);
  return w === null || r === null ? null : round2(w - r);
}

const settingsOf = (r: SleeperRoster) => r.settings ?? {};

/** Positions short of the starting slots (plus a skill-position backup), and the weeks a bye leaves the team short. */
export function teamNeeds(players: WPlayer[], slots: string[], positions: string[], week: number): Pick<TeamRow, 'needs' | 'byes'> {
  const healthy = players.filter((p) => !UNAVAILABLE.has(p.inj ?? ''));
  const required = (pos: string) => slots.filter((s) => s === pos).length;
  const needs = Object.fromEntries(positions.flatMap((pos) => {
    const short = required(pos) + (COVER[pos] ?? 0) - healthy.filter((p) => p.pos === pos).length;
    return short > 0 ? [[pos, short]] : [];
  }));
  const byes = Array.from({ length: BYE_LEAD + 1 }, (_, i) => week + i).flatMap((w) => positions.filter((pos) => w === week || !STREAMED.has(pos)).flatMap((pos) => {
    const here = healthy.filter((p) => p.pos === pos);
    const out = here.filter((p) => p.bye === w).length;
    const short = required(pos) - (here.length - out);
    return out > 0 && short > 0 ? [{ week: w, pos, out, short }] : [];
  }));
  return { needs, byes };
}

function teamRows(rosters: SleeperRoster[], users: SleeperUser[], deps: { type: WaiverType; budget: number; slots: string[]; positions: string[]; week: number; mineId: number; wp: (id: string) => WPlayer }): TeamRow[] {
  return rosters.map((r) => {
    const benched = new Set<string>([...(r.reserve ?? []), ...(r.taxi ?? [])]);
    const players = (r.players ?? []).filter((id) => !benched.has(id)).map(deps.wp);
    const user = users.find((u) => u.user_id === r.owner_id);
    return {
      rosterId: r.roster_id,
      team: user?.metadata?.team_name ?? user?.display_name ?? `roster ${r.roster_id}`,
      mine: r.roster_id === deps.mineId,
      priority: settingsOf(r).waiver_position ?? null,
      faabLeft: deps.type === 'faab' ? deps.budget - (settingsOf(r).waiver_budget_used ?? 0) : null,
      ...teamNeeds(players, deps.slots, deps.positions, deps.week),
    };
  });
}

function freeAgents(dump: SleeperPlayers, taken: Set<string>, positions: string[], wp: (id: string) => Valued, trending: Map<string, number>, research: SleeperResearch, cut: number, extraIds: string[] = []) {
  const free: Record<string, FreeAgent> = {};
  for (const [id, p] of Object.entries(dump)) {
    if (taken.has(id) || p.active === false || !p.position || !positions.includes(p.position)) continue;
    const w = wp(id);
    if (w.team) free[id] = { ...w, owned: research[id]?.owned ?? null, adds: trending.get(id) ?? null };
  }
  const all = Object.values(free).sort((a, b) => b.proj - a.proj || a.id.localeCompare(b.id));
  const widely = all.filter((p) => (p.owned ?? 0) >= cut || (p.adds ?? 0) > 0).map((p) => p.id);
  const extra = extraIds.filter((id) => free[id]);
  const buckets = Object.fromEntries(positions.map((pos) => {
    const top = all.filter((p) => p.pos === pos).slice(0, TOP_PER_POS).map((p) => p.id);
    const add = [...widely, ...extra].filter((id) => free[id].pos === pos);
    return [pos, [...new Set([...top, ...add])].sort((a, b) => free[b].proj - free[a].proj || a.localeCompare(b))];
  }));
  return { free, buckets, widely };
}

export async function buildWaiverFacts(deps: WaiverDeps, snap: LeagueSnap, input: LineupInput, at: number): Promise<WaiverFacts> {
  const { league, users, rosters } = snap.data;
  const { user, roster } = ownerTeam(snap, input.owner);
  const season = league.season ?? '';
  const [{ dump, proj, schedule, recent, rawMarket }, adds, research, stats, activity] = await Promise.all([
    fetchWeekBundle(deps, league, input.week),
    deps.client.trending('add', 24, TRENDING_LIMIT),
    deps.client.research(season, input.week),
    seasonStats(deps.client, season),
    leagueActivity(deps.client, input.league, input.week),
  ]);
  const type = WAIVER_TYPES[league.settings?.waiver_type ?? 0];
  if (!type) throw new Error(`sleeper: unknown waiver_type ${league.settings?.waiver_type}`);
  const key = ptsKey(league.scoring_settings?.rec);
  const byes = byeWeeks(schedule);
  const wp = (id: string): Valued => valued(id, dump, proj, key, byes, stats);
  const slots = lineupSlots(league.roster_positions ?? []);
  const positions = POSITIONS.filter((pos) => slots.some((s) => fits(s, pos)));
  const budget = league.settings?.waiver_budget ?? 0;
  const table = teamRows(rosters, users, { type, budget, slots, positions, week: input.week, mineId: roster.roster_id, wp });
  const taken = new Set<string>(rosters.flatMap((r) => r.players ?? []));
  const starters = new Set<string>(roster.starters ?? []);
  const ir = new Set<string>(roster.reserve ?? []);
  const mine = Object.fromEntries((roster.players ?? []).filter((id) => dump[id]).map((id) => [id, { ...wp(id), role: ir.has(id) ? 'ir' : starters.has(id) ? 'starter' : 'bench' } as Mine]));
  const breakouts = scanBreakouts(recent.weeks, dump, taken, research, key, 4).filter((b) => positions.includes(dump[b.playerId]?.position ?? ''));
  const fa = freeAgents(dump, taken, positions, wp, new Map(adds.map((t) => [t.player_id, t.count])), research, wideOwned(rosters.length), breakouts.map((b) => b.playerId));
  const shownIds = [...Object.values(fa.buckets).flat(), ...Object.keys(mine)];
  const market = pickMarket(rawMarket, shownIds);
  const playoffStart = Number(league.settings?.playoff_week_start ?? 15);
  const facts: WaiverFacts = {
    league: input.league,
    week: input.week,
    team: user.metadata?.team_name ?? user.display_name,
    waiverType: type,
    myPriority: settingsOf(roster).waiver_position ?? null,
    faabLeft: table.find((t) => t.mine)!.faabLeft,
    teams: rosters.length,
    table,
    ...fa,
    roster: mine,
    news: {},
    context: contextLines(shownIds, { dump, schedule, key, week: input.week, recent, market, playoffStart }),
    depth: faDepth(Object.values(fa.free), starterBar(Object.values(mine).filter((p) => p.role === 'starter'), worth), worth),
    ...(breakouts.length && { breakouts }),
    ...(Object.keys(activity).length && { activity }),
    ...(Object.keys(market).length && { market }),
  };
  facts.news = await newsFor(deps.news, closeCalls(facts), at);
  return facts;
}

/** Players whose claim or drop is close: the top free agent per position and any within CLOSE_GAP of it, every widely-owned or breakout one, and the weakest bench players. */
export function closeCalls(f: WaiverFacts): WPlayer[] {
  const out = new Set<WPlayer>(f.widely.map((id) => f.free[id]));
  for (const b of f.breakouts ?? []) if (f.free[b.playerId]) out.add(f.free[b.playerId]);
  for (const ids of Object.values(f.buckets)) {
    const top = f.free[ids[0]];
    if (top) ids.map((id) => f.free[id]).filter((p) => top.proj - p.proj < CLOSE_GAP).forEach((p) => out.add(p));
  }
  const bench = Object.values(f.roster).filter((p) => p.role === 'bench').sort((a, b) => a.proj - b.proj);
  bench.slice(0, 2).forEach((p) => out.add(p));
  return [...out];
}
