import type { SleeperClient } from '../client.ts';
import { contextLines, fetchRecent } from '../context.ts';
import { POSITIONS, ptsKey, type LineupInput, type NewsItem } from '../lineup/facts.ts';
import { newsFor, type Searchable } from '../lineup/news.ts';
import type { MarketFetch, SleeperGame, SleeperLeague, SleeperPlayer, SleeperPlayers, SleeperResearch, SleeperTrending, SnapshotPlayer, StoredSnapshot } from '../ports.ts';
import { fetchMarketFor, scanBreakouts, scanRosterMovers, type BreakoutSignal, type RosterMover } from '../signals.ts';

/** A player as the trends job names him; `depth` is Sleeper's depth_chart_order. */
export type TrendPlayer = { id: string; name: string; pos: string | null; team: string | null; inj: string | null; depth: number | null };
/** One Sleeper field that moved between two snapshots. */
export type Change = { playerId: string; field: 'injury' | 'depth'; from: string | number | null; to: string | number | null };
export type Trending = { playerId: string; adds: number };

/** What the scout (trends) job computed in code and the model writes from; the rubric's gates check the card against it. */
export type TrendsFacts = {
  league: string;
  week: number;
  /** The snapshot day this run reads, and the earlier one it is diffed against (null on the first day). */
  date: string;
  since: string | null;
  changes: Change[];
  /** Top 24-hour adds of players no team in the league holds. */
  trending: Trending[];
  /** Every player the changes, movers, breakouts and trending list name, by id. */
  players: Record<string, TrendPlayer>;
  news: Record<string, NewsItem[]>;
  /** Player ids on the owner's own roster, so the scout prioritizes roster-relevant moves. */
  ownerRoster?: string[];
  /** Usage/snap shifts and buy-low/sell-high flags on the owner's own roster. */
  rosterMovers?: RosterMover[];
  /** Unrostered NFL players showing breakout snaps/targets/RZ volume before Sleeper's trending list catches them. */
  breakouts?: BreakoutSignal[];
  /** Compact usage, market and matchup context per player id. */
  context?: Record<string, string>;
};

export type SnapshotRef = { date: string; takenAt: string };
export type TrendsFactsDeps = {
  client: SleeperClient;
  history: (league: string) => Promise<SnapshotRef[]>;
  snapshotOn: (league: string, date: string) => Promise<StoredSnapshot>;
  news?: (p: Searchable, at: number) => Promise<NewsItem[]>;
  market?: MarketFetch;
};

export const TRENDING_LIMIT = 25;
export const TOP_TRENDING = 5;
/** Searches per run: each costs an Exa call, prioritized across roster moves, changes, breakouts and trending adds. */
export const MAX_SEARCHED = 12;

const named = (p: SleeperPlayer) => [p.first_name, p.last_name].filter(Boolean).join(' ');
const WATCH_INJ = new Set(['Questionable', 'Doubtful']);

/** Injury and depth moves of players rostered on both days; a newly rostered player has no yesterday to move from. */
export function diffSnapshots(prev: StoredSnapshot['data'], cur: StoredSnapshot['data']): Change[] {
  const out: Change[] = [];
  for (const [id, now] of Object.entries(cur.players)) {
    const was = prev.players[id];
    if (!was) continue;
    if ((was.injury ?? null) !== (now.injury ?? null)) out.push({ playerId: id, field: 'injury', from: was.injury ?? null, to: now.injury ?? null });
    if ((was.depth ?? null) !== (now.depth ?? null)) out.push({ playerId: id, field: 'depth', from: was.depth ?? null, to: now.depth ?? null });
  }
  return out.sort((a, b) => Number(b.field === 'injury') - Number(a.field === 'injury') || a.playerId.localeCompare(b.playerId));
}

function trendingFree(trending: SleeperTrending[], dump: SleeperPlayers, rostered: Set<string>): Trending[] {
  return trending
    .filter((t) => !rostered.has(t.player_id) && dump[t.player_id]?.team && POSITIONS.includes(dump[t.player_id]?.position ?? ''))
    .slice(0, TOP_TRENDING)
    .map((t) => ({ playerId: t.player_id, adds: t.count }));
}

function ownerIds(data: StoredSnapshot['data'], owner: string): string[] {
  const user = (data.users ?? []).find((u) => [u.user_id, u.display_name, u.username].includes(owner));
  const roster = user && (data.rosters ?? []).find((r) => r.owner_id === user.user_id);
  return Array.isArray(roster?.players) ? roster.players : [];
}

function toPlayer(id: string, p: SnapshotPlayer): TrendPlayer {
  return { id, name: p.name, pos: p.position ?? null, team: p.team ?? null, inj: p.injury ?? null, depth: p.depth ?? null };
}

function searchQueue(ownerSet: Set<string>, changes: Change[], movers: RosterMover[], breakouts: BreakoutSignal[], rising: Trending[], snapPlayers: Record<string, SnapshotPlayer>): string[] {
  const mineWatch = [...ownerSet].filter((id) => WATCH_INJ.has(snapPlayers?.[id]?.injury ?? ''));
  const ordered = [
    ...changes.filter((c) => ownerSet.has(c.playerId)).map((c) => c.playerId),
    ...movers.map((m) => m.playerId),
    ...mineWatch,
    ...changes.filter((c) => !ownerSet.has(c.playerId)).map((c) => c.playerId),
    ...breakouts.map((b) => b.playerId),
    ...rising.map((t) => t.playerId),
  ];
  return [...new Set(ordered)].slice(0, MAX_SEARCHED);
}

async function loadSeasonData(deps: TrendsFactsDeps, league: SleeperLeague | undefined, week: number) {
  const season = league?.season;
  if (!season) return { recent: { weeks: [], scores: [] }, schedule: [] as SleeperGame[], research: {} as SleeperResearch, market: {} };
  const [recent, schedule, research, market] = await Promise.all([
    fetchRecent(deps.client, season, week),
    deps.client.schedule(season).catch(() => []),
    deps.client.research(season, week).catch(() => ({})),
    fetchMarketFor(deps.market, league),
  ]);
  return { recent, schedule: Array.isArray(schedule) ? schedule : [], research, market };
}

function collectPlayers(
  snap: StoredSnapshot,
  dump: SleeperPlayers,
  myIds: string[],
  changes: Change[],
  movers: RosterMover[],
  breakouts: BreakoutSignal[],
  rising: Trending[],
): Record<string, TrendPlayer> {
  const players: Record<string, TrendPlayer> = {};
  const addDump = (id: string) => {
    const p = dump[id];
    if (p && !players[id]) players[id] = toPlayer(id, { name: named(p) || id, position: p.position, team: p.team, injury: p.injury_status, depth: p.depth_chart_order });
  };
  for (const c of changes) players[c.playerId] = toPlayer(c.playerId, snap.data.players[c.playerId]);
  for (const id of myIds) if (WATCH_INJ.has(snap.data.players?.[id]?.injury ?? '')) players[id] = toPlayer(id, snap.data.players[id]);
  for (const m of movers) addDump(m.playerId);
  for (const b of breakouts) addDump(b.playerId);
  for (const t of rising) addDump(t.playerId);
  return players;
}

/** Today's snapshot diff, owner roster role shifts, hidden unrostered breakouts, rising free agents, and dated news explaining why. */
export async function buildTrendsFacts(deps: TrendsFactsDeps, snap: StoredSnapshot, input: LineupInput, at: number): Promise<TrendsFacts> {
  const date = snap.date ?? '';
  const earlier = (await deps.history(input.league)).find((h) => h.date < date);
  const [prev, dump, trending, extra] = await Promise.all([
    earlier ? deps.snapshotOn(input.league, earlier.date) : Promise.resolve(undefined),
    deps.client.players(),
    deps.client.trending('add', 24, TRENDING_LIMIT),
    loadSeasonData(deps, snap.data.league, input.week),
  ]);
  const rostered = new Set<string>((snap.data.rosters ?? []).flatMap((r) => r.players ?? []));
  const myIds = ownerIds(snap.data, input.owner);
  const key = ptsKey(snap.data.league?.scoring_settings?.rec);
  const changes = prev ? diffSnapshots(prev.data, snap.data) : [];
  const rising = trendingFree(trending, dump, rostered);
  const rosterMovers = scanRosterMovers(myIds, extra.recent.weeks, dump, key);
  const breakouts = scanBreakouts(extra.recent.weeks, dump, rostered, extra.research, key);
  const players = collectPlayers(snap, dump, myIds, changes, rosterMovers, breakouts, rising);
  const allIds = Object.keys(players);
  const context = extra.recent.weeks.length && allIds.length
    ? contextLines(allIds, { dump, schedule: extra.schedule, key, week: input.week, recent: extra.recent, market: extra.market })
    : undefined;
  const toSearch = searchQueue(new Set(myIds), changes, rosterMovers, breakouts, rising, snap.data.players)
    .filter((id) => players[id])
    .map((id) => ({ ...players[id], pos: players[id].pos ?? '' }));
  const facts: TrendsFacts = {
    league: input.league, week: input.week, date, since: earlier?.date ?? null,
    changes, trending: rising, players, news: {},
    ...(myIds.length && { ownerRoster: myIds }),
    ...(rosterMovers.length && { rosterMovers }),
    ...(breakouts.length && { breakouts }),
    ...(context && { context }),
  };
  facts.news = await newsFor(deps.news, toSearch, at);
  return facts;
}
