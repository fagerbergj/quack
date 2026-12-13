import { UNAVAILABLE, voidGame } from './games.ts';
import type { MarketFetch, MarketMap, SleeperClient, SleeperGame, SleeperLeague, SleeperPlayer, SleeperPlayers, SleeperScore, StatMap, StatRow } from './ports.ts';
import { fetchMarketFor, marketTag, playoffSchedule, scoreMeta, usageSummary, weatherAlert, winProbTag } from './signals.ts';

/** Prior weeks behind a defense rank; recent form reads his team's last FORM_GAMES games of them. */
const DVP_WEEKS = 6;
const FORM_GAMES = 4;

const FORM_LEGEND = "After |: Ln = his points in his NFL team's last n games (up to 4), newest first (- = did not play); snap share (A%->B% when latest game moved >=10pp); targets/touches, RZ targets, air yds; mkt POS# = independent ROS consensus rank & 30d trend";
export const CONTEXT_LEGEND = `${FORM_LEGEND}; vs OPP #n = OPP's 6-wk PPR defense rank (1 allows fewest of 32); PO easy/tough #n = playoff weeks avg defense rank; team record, ppg, spread, win%, outdoor WX alert; who is out.`;
export const TRADE_LEGEND = `${FORM_LEGEND}; PO easy/tough #n = playoff weeks avg defense rank; who is out.`;

/** A player's context as a row suffix; facts sealed before context existed carry none. */
export const contextTail = (context: Record<string, string> | undefined, id: string) => (context?.[id] ? ` | ${context[id]}` : '');

/** Prior weeks' stats (newest first) and this week's scores; a failed or missing week is dropped, never thrown. */
export type Recent = { weeks: Array<{ week: number; stats: StatMap }>; scores: SleeperScore[] };

export async function fetchRecent(client: SleeperClient, season: string, week: number): Promise<Recent> {
  const wanted = Array.from({ length: DVP_WEEKS }, (_, i) => week - 1 - i).filter((w) => w >= 1);
  const [scores, ...stats] = await Promise.all([client.scores(season, week).catch(() => []), ...wanted.map((w) => client.stats(season, w).catch(() => null))]);
  return { weeks: wanted.flatMap((w, i) => (stats[i] && typeof stats[i] === 'object' ? [{ week: w, stats: stats[i]! }] : [])), scores: Array.isArray(scores) ? scores : [] };
}

/** Fetches the common weekly Sleeper + market bundle shared by lineup, waivers and trades. */
export async function fetchWeekBundle(deps: { client: SleeperClient; market?: MarketFetch }, league: SleeperLeague, week: number) {
  const season = league.season ?? '';
  const [dump, proj, schedule, recent, rawMarket] = await Promise.all([
    deps.client.players(), deps.client.projections(season, week), deps.client.schedule(season), fetchRecent(deps.client, season, week), fetchMarketFor(deps.market, league),
  ]);
  return { dump, proj, schedule, recent, rawMarket };
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Common player identity and weekly projection shared by lineup and waiver facts. */
export function basePlayer(id: string, dump: SleeperPlayers, proj: StatMap, key: string) {
  const p = dump[id] ?? {};
  const pos = p.position ?? '';
  const team: string | null = p.team ?? (pos === 'DEF' ? id : null);
  return {
    id,
    name: [p.first_name, p.last_name].filter(Boolean).join(' ') || id,
    pos,
    team,
    inj: p.injury_status ?? null,
    proj: r2(proj[id]?.[key] ?? 0),
  };
}

/** Rank 1-32 of each defense against `pos`, by Sleeper's per-game fantasy points allowed to it (PPR), fewest first. */
export function dvpRanks(weeks: Recent['weeks'], pos: string): Map<string, number> {
  const field = `fan_pts_allow_${pos.toLowerCase()}`;
  const by = new Map<string, number[]>();
  for (const { stats } of weeks) {
    for (const [team, s] of Object.entries(stats)) {
      const val = s?.[field];
      if ((s?.gp ?? 0) > 0 && typeof val === 'number' && Number.isFinite(val)) by.set(team, [...(by.get(team) ?? []), val]);
    }
  }
  const avg = [...by].map(([team, v]) => [team, v.reduce((a, b) => a + b, 0) / v.length] as const).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  return new Map(avg.map(([team], i) => [team, i + 1]));
}

type DepthPlayer = SleeperPlayer & { id: string; depth_chart_order: number };
type Ctx = { dump: SleeperPlayers; schedule: SleeperGame[]; key: string; week: number; recent: Recent; ranks: Map<string, Map<string, number>>; depth: Map<string, DepthPlayer[]>; brief: boolean; market?: MarketMap; playoffStart?: number };
type TeamGame = { stats: StatMap; opp: string };

const opponent = (schedule: SleeperGame[], week: number, team: string): string | undefined => {
  const g = schedule.find((x) => x.week === week && (x.home === team || x.away === team) && !voidGame(x.status));
  return g && (g.home === team ? g.away : g.home);
};

/** His team's last FORM_GAMES games among the fetched weeks, newest first. */
const teamGames = (team: string, c: Ctx): TeamGame[] =>
  c.recent.weeks.flatMap(({ week, stats }) => { const opp = opponent(c.schedule, week, team); return opp ? [{ stats, opp }] : []; }).slice(0, FORM_GAMES);

function form(id: string, pos: string, games: TeamGame[], key: string): string[] {
  const mine = games.map((g) => ((g.stats[id]?.gp ?? 0) > 0 ? g.stats[id]! : null));
  const played = mine.filter((s): s is StatRow => s !== null);
  if (!played.length) return ['no recent data'];
  return [`L${games.length} ${mine.map((s) => (s ? Math.round(s[key] ?? 0) : '-')).join('/')}`, ...usageSummary(pos, played)];
}

function ranksFor(pos: string, c: Ctx): Map<string, number> {
  if (!c.ranks.has(pos)) c.ranks.set(pos, dvpRanks(c.recent.weeks, pos));
  return c.ranks.get(pos)!;
}

function matchup(pos: string, team: string, c: Ctx): string[] {
  const opp = opponent(c.schedule, c.week, team);
  if (!opp) return [];
  const rank = ranksFor(pos, c).get(opp);
  return [`vs ${opp}${rank ? ` #${rank}` : ''}`];
}

/** Record, scoring, spread, implied win% and outdoor weather alert from this week's scores. */
function teamLine(team: string, games: TeamGame[], c: Ctx): string {
  const g = scoreMeta(c.recent.scores, team);
  const record: string | undefined = (g?.home_team === team ? g?.home_record : g?.away_record)?.replace(/-0$/, '');
  const spread = g?.spread?.[team];
  const pts = games.map((x) => x.stats[x.opp]?.pts_allow).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  return [
    record,
    pts.length ? `${Math.round(pts.reduce((a, b) => a + b, 0) / pts.length)}ppg` : undefined,
    typeof spread === 'number' && Number.isFinite(spread) ? `${spread > 0 ? '+' : ''}${spread}` : undefined,
    winProbTag(c.recent.scores, team),
    weatherAlert(c.recent.scores, team),
  ].filter(Boolean).join(' ');
}

const status = (p: SleeperPlayer) => `${p.last_name} ${p.injury_status}`;

/** The healthy QB at the top of the depth chart, naming any top-two QB who is out. */
function qbLine(team: string, c: Ctx): string[] {
  const qbs = (c.depth.get(team) ?? []).filter((p) => p.position === 'QB');
  const out = qbs.filter((p) => p.depth_chart_order <= 2 && UNAVAILABLE.has(p.injury_status ?? ''));
  if (!out.length) return [];
  return [`QB ${qbs.find((p) => !UNAVAILABLE.has(p.injury_status ?? ''))?.last_name ?? '?'} (${out.map(status).join(', ')})`];
}

const teammatesOut = (id: string, pos: string, team: string, c: Ctx): string[] =>
  (c.depth.get(team) ?? []).filter((p) => p.id !== id && p.position === pos && p.depth_chart_order <= 2 && UNAVAILABLE.has(p.injury_status ?? '')).map(status);

function lineOf(id: string, c: Ctx): string {
  const p = c.dump[id] ?? {};
  const pos: string = p.position ?? '';
  const team: string | undefined = p.team ?? (pos === 'DEF' ? id : undefined);
  if (!team) return 'no recent data';
  const games = teamGames(team, c);
  const qb = pos === 'QB' || pos === 'DEF' ? [] : qbLine(team, c);
  const mkt = marketTag(pos, c.market?.[id]);
  const po = c.playoffStart && pos ? playoffSchedule(team, pos, c.schedule, c.week, c.playoffStart, ranksFor(pos, c)) : undefined;
  const week = c.brief ? [] : [...matchup(pos, team, c), teamLine(team, games, c)];
  return [...form(id, pos, games, c.key), mkt, po, ...week, ...qb, ...teammatesOut(id, pos, team, c)].filter(Boolean).join(', ');
}

/** Players with a depth-chart spot, by NFL team, depth order first. */
function depthByTeam(dump: SleeperPlayers): Map<string, DepthPlayer[]> {
  const by = new Map<string, DepthPlayer[]>();
  for (const [id, p] of Object.entries(dump)) {
    if (p?.team && typeof p.depth_chart_order === 'number' && Number.isFinite(p.depth_chart_order)) {
      by.set(p.team, [...(by.get(p.team) ?? []), { ...p, id, depth_chart_order: p.depth_chart_order }]);
    }
  }
  for (const list of by.values()) list.sort((a, b) => a.depth_chart_order - b.depth_chart_order);
  return by;
}

/** One compact line per player: recent form, usage trajectory, market rank, matchup, weather and who around him is out. `brief` drops this week's matchup. */
export function contextLines(ids: string[], d: { dump: SleeperPlayers; schedule: SleeperGame[]; key: string; week: number; recent: Recent; brief?: boolean; market?: MarketMap; playoffStart?: number }): Record<string, string> {
  const c: Ctx = { ...d, ranks: new Map(), depth: depthByTeam(d.dump), brief: d.brief ?? false };
  return Object.fromEntries([...new Set(ids)].map((id) => [id, lineOf(id, c)]));
}

/** Per position, how many free agents reach `level` there, e.g. "K: 19 FA ≥ 7". */
export function faDepth<P extends { pos: string }>(free: P[], level: Record<string, number>, value: (p: P) => number | null): string[] {
  return Object.entries(level).map(([pos, bar]) => `${pos}: ${free.filter((p) => p.pos === pos && (value(p) ?? 0) >= bar).length} FA ≥ ${r1(bar)}`);
}

/** The weakest starter's value at each position: the bar a free agent must reach to start. */
export function starterBar<P extends { pos: string }>(starters: P[], value: (p: P) => number | null): Record<string, number> {
  const bar: Record<string, number> = {};
  for (const p of starters) { const v = value(p); if (v !== null) bar[p.pos] = Math.min(bar[p.pos] ?? Infinity, v); }
  return bar;
}
