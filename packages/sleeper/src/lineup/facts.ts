import type { SleeperClient } from '../client.ts';
import { basePlayer, contextLines, fetchWeekBundle } from '../context.ts';
import { kickoffsByGame, UNAVAILABLE, voidGame } from '../games.ts';
import type { LeagueSnap, MarketFetch, MarketMap, SleeperGame, SleeperMatchup, SleeperPlayers, SleeperRoster, SleeperScore, SleeperUser, StatMap } from '../ports.ts';
import { pickMarket, weatherAlert } from '../signals.ts';
import { newsFor, type Searchable } from '../news.ts';
import { bestLineup, fits, lineupSlots, numberSlots } from './slots.ts';

export type Game = { opponent: string; home: boolean; kickoff: string | null; locked: boolean; status: string | null };
export type PlayerFact = { id: string; name: string; pos: string; team: string | null; inj: string | null; proj: number; game: Game | null };
/** `date` is the report's own publication time (ISO), never the fetch time. */
/** `excerpt` is the highlight that names the player, kept when the title does not, so a reader sees why the report is his. */
export type NewsItem = { title: string; url: string; date: string; excerpt?: string };

/** What the lineup job computed in code and the model reasons over; the rubric's gates check the card against it. */
export type Facts = {
  league: string;
  week: number;
  team: string;
  record: string;
  opponent: string | null;
  /** Numbered slots with a player or a candidate, in starters order. */
  slots: string[];
  /** The player now in each slot (Sleeper's own lineup), null when empty. */
  current: Record<string, string | null>;
  /** Slots whose incumbent's game has not locked: the only ones that may change. */
  open: string[];
  players: Record<string, PlayerFact>;
  /** Per open slot, unlocked legal players best first. */
  candidates: Record<string, string[]>;
  baseline: Array<{ slot: string; id: string; name: string; pos: string; proj: number }>;
  oppProj: number | null;
  news: Record<string, NewsItem[]>;
  /** Per player id, one line of recent form, usage, market rank and matchup (`contextLines`). */
  context: Record<string, string>;
  /** Consensus ROS market values (FantasyCalc) for rostered players, when available. */
  market?: MarketMap;
  /** Outdoor weather alerts by player id (wind >=15mph, rain/snow, freezing); absent for domes/calm games. */
  weather?: Record<string, string>;
  /** Matchup posture from projected margin: favorite (>=10) leans floor, underdog (<=-10) leans ceiling. */
  posture?: { label: 'favorite' | 'underdog' | 'even'; margin: number };
};

export type LineupInput = { league: string; week: number; owner: string };
export type FactsDeps = { client: SleeperClient; news?: (p: Searchable, at: number) => Promise<NewsItem[]>; market?: MarketFetch };

export { UNAVAILABLE } from '../games.ts';
export const POSITIONS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
/** A bench player this close to a starter's projection makes the slot a close call. */
export const CLOSE_GAP = 4.5;

export const ptsKey = (rec: unknown) => (rec === 1 ? 'pts_ppr' : rec === 0.5 ? 'pts_half_ppr' : 'pts_std');
export const round2 = (n: number) => Math.round(n * 100) / 100;

/** One week's games by NFL team, joined on game_id so a missing score leaves the kickoff unknown rather than borrowing another game's. */
function gamesByTeam(schedule: SleeperGame[], scores: SleeperScore[], week: number, at: number): Map<string, Game> {
  const starts = kickoffsByGame(scores);
  const out = new Map<string, Game>();
  for (const g of schedule.filter((x) => x.week === week && !voidGame(x.status))) {
    const start = g.game_id ? starts.get(g.game_id) : undefined;
    const locked = g.status === 'in_game' || g.status === 'complete' || (start !== undefined && start <= at);
    const kickoff = start === undefined ? null : new Date(start).toISOString();
    out.set(g.home, { opponent: g.away, home: true, kickoff, locked, status: g.status ?? null });
    out.set(g.away, { opponent: g.home, home: false, kickoff, locked, status: g.status ?? null });
  }
  return out;
}

function playerFact(id: string, dump: SleeperPlayers, proj: StatMap, key: string, games: Map<string, Game>): PlayerFact {
  const base = basePlayer(id, dump, proj, key);
  return { ...base, game: (base.team && games.get(base.team)) || null };
}

const usable = (p: PlayerFact) => !UNAVAILABLE.has(p.inj ?? '') && p.game !== null && !p.game.locked;

export function ownerTeam(snap: { data: { users: SleeperUser[]; rosters: SleeperRoster[] } }, owner: string) {
  const { users, rosters } = snap.data;
  const user = users.find((u) => [u.user_id, u.display_name, u.username].includes(owner));
  const roster = user && rosters.find((r) => r.owner_id === user.user_id);
  if (!roster || !user) throw new Error(`sleeper: no team for ${owner}`);
  return { user, roster };
}

/** The slots this team fills, who is in them now, and which may still change. */
function slotState(slotNames: string[], mine: SleeperMatchup, players: Record<string, PlayerFact>) {
  const starters = mine.starters ?? [];
  const current = Object.fromEntries(slotNames.map((s, i) => [s, players[starters[i]] ? starters[i] : null]));
  const open = slotNames.filter((s) => !current[s] || !players[current[s]!].game?.locked);
  const ids = Object.keys(players);
  const candidates = Object.fromEntries(open.map((s) => [s, ids.filter((id) => fits(s, players[id].pos) && usable(players[id])).sort((a, b) => players[b].proj - players[a].proj)]));
  // With nobody better, an unavailable incumbent still stays in an open slot.
  for (const s of open) if (!candidates[s].length && current[s]) candidates[s] = [current[s]!];
  return { current, open, candidates };
}

const postureOf = (myProj: number, oppProj: number | null) => {
  if (oppProj === null) return undefined;
  const margin = round2(myProj - oppProj);
  const label: 'favorite' | 'underdog' | 'even' = margin >= 10 ? 'favorite' : margin <= -10 ? 'underdog' : 'even';
  return { label, margin };
};

const weatherFor = (ids: string[], players: Record<string, PlayerFact>, scores: SleeperScore[]) =>
  Object.fromEntries(ids.flatMap((id) => {
    const wx = players[id].team ? weatherAlert(scores, players[id].team!) : undefined;
    return wx ? [[id, wx]] : [];
  }));

export async function buildFacts(deps: FactsDeps, snap: LeagueSnap, input: LineupInput, at: number): Promise<Facts> {
  const { league, users, rosters } = snap.data;
  const { user, roster } = ownerTeam(snap, input.owner);
  const [matchups, scores, { dump, proj, schedule, recent, rawMarket }] = await Promise.all([
    deps.client.matchups(input.league, input.week), deps.client.scores(league.season ?? '', input.week), fetchWeekBundle(deps, league, input.week),
  ]);
  const mine = matchups.find((m) => m.roster_id === roster.roster_id);
  if (!mine) throw new Error(`sleeper: no week ${input.week} matchup for roster ${roster.roster_id}`);
  const theirs = matchups.find((m) => m.matchup_id === mine.matchup_id && m.roster_id !== mine.roster_id);
  const games = gamesByTeam(schedule, scores, input.week, at);
  const key = ptsKey(league.scoring_settings?.rec);

  const slotNames = numberSlots(lineupSlots(league.roster_positions ?? []));
  const benched = new Set<string>([...(roster.reserve ?? []), ...(roster.taxi ?? [])]);
  const ids: string[] = (mine.players ?? []).filter((id) => id !== '0' && !benched.has(id));
  const players = Object.fromEntries(ids.map((id) => [id, playerFact(id, dump, proj, key, games)]));
  const { current, open, candidates } = slotState(slotNames, mine, players);

  const eligible = Object.values(players).filter((p) => !UNAVAILABLE.has(p.inj ?? ''));
  const baseline = bestLineup(slotNames, eligible.map((p) => ({ id: p.id, pos: p.pos, pts: p.proj }))).flatMap((id, i) => (id ? [{ slot: slotNames[i], id, name: players[id].name, pos: players[id].pos, proj: players[id].proj }] : []));
  const opponentRoster = rosters.find((r) => r.roster_id === theirs?.roster_id);
  const record = (r: SleeperRoster | undefined) => `${r?.settings?.wins ?? 0}-${r?.settings?.losses ?? 0}`;
  const oppProj = theirs ? round2((theirs.starters ?? []).reduce((n, id) => n + (proj[id]?.[key] ?? 0), 0)) : null;
  const myProj = round2(baseline.reduce((n, b) => n + b.proj, 0));
  const market = pickMarket(rawMarket, ids);
  const weather = weatherFor(ids, players, scores);
  const posture = postureOf(myProj, oppProj);
  const facts: Facts = {
    league: input.league,
    week: input.week,
    team: user.metadata?.team_name ?? user.display_name,
    record: record(roster),
    opponent: users.find((u) => u.user_id === opponentRoster?.owner_id)?.display_name ?? null,
    slots: slotNames.filter((s) => current[s] || candidates[s]?.length),
    current,
    open,
    players,
    candidates,
    baseline,
    oppProj,
    news: {},
    context: contextLines(ids, { dump, schedule, key, week: input.week, recent, market }),
    ...(Object.keys(market).length && { market }),
    ...(Object.keys(weather).length && { weather }),
    ...(posture && { posture }),
  };
  facts.news = await newsFor(deps.news, closeCalls(facts), at);
  return facts;
}

const snapSurged = (line: string | undefined) => {
  const m = /snap (\d+)%->(\d+)%/.exec(line ?? '');
  return m ? Number(m[2]) - Number(m[1]) >= 15 : false;
};

function isCloseCandidate(f: Facts, p: PlayerFact, inc: PlayerFact | undefined): boolean {
  if (p.inj === 'Questionable' || !!f.weather?.[p.id]) return true;
  if (!inc || p.id === inc.id) return false;
  if (Math.abs(p.proj - inc.proj) < CLOSE_GAP || snapSurged(f.context?.[p.id])) return true;
  const incMkt = f.market?.[inc.id]?.value;
  return incMkt !== undefined && (f.market?.[p.id]?.value ?? 0) > incMkt;
}

/** Players whose status, projection gap, market disagreement, weather alert or snap surge makes the call close. */
export function closeCalls(f: Facts): PlayerFact[] {
  const out = new Set<PlayerFact>();
  for (const s of f.open) {
    const inc = f.current[s] ? f.players[f.current[s]!] : undefined;
    for (const id of f.candidates[s]) if (isCloseCandidate(f, f.players[id], inc)) out.add(f.players[id]);
    if (inc && (inc.inj === 'Questionable' || !!f.weather?.[inc.id])) out.add(inc);
  }
  return [...out];
}
