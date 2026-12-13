import { voidGame } from './games.ts';
import type {
  MarketFetch, MarketMap, MarketOpts, MarketValue, SleeperClient, SleeperGame, SleeperLeague,
  SleeperPlayers, SleeperResearch, SleeperScore, SleeperScoreMeta, SleeperTransaction, StatMap, StatRow,
} from './ports.ts';

const MARKET_TTL_MS = 6 * 60 * 60_000;
const MARKET_TIMEOUT_MS = 10_000;
const SKILL_POS = new Set(['RB', 'WR', 'TE']);
const BREAKOUT_POS = new Set(['QB', 'RB', 'WR', 'TE']);
const DOME_TYPES = new Set(['dome', 'retractable_dome']);
const BAD_WX = /\b(rain|snow|storm|shower|sleet|blizzard|thunderstorm|drizzle|hail)\b/i;

const r1 = (n: number) => Math.round(n * 10) / 10;
const sum = (rows: StatRow[], f: (s: StatRow) => number | undefined) => rows.reduce((n, s) => n + (f(s) || 0), 0);
const snapPctOf = (s: StatRow | undefined): number | null => ((s?.tm_off_snp ?? 0) > 0 ? Math.round((100 * (s?.off_snp ?? 0)) / s!.tm_off_snp!) : null);
const touchesOf = (s: StatRow | undefined) => (s?.rush_att ?? 0) + (s?.rec ?? 0);

/** Derives FantasyCalc league parameters from a Sleeper league object. */
export function marketOptsFromLeague(league: SleeperLeague): MarketOpts {
  const slots: string[] = Array.isArray(league?.roster_positions) ? league.roster_positions : [];
  const qbSlots = slots.filter((p) => p === 'QB' || p === 'SUPER_FLEX').length;
  const rec = league?.scoring_settings?.rec;
  return {
    isDynasty: (league?.settings?.type ?? 0) === 2,
    numQbs: qbSlots >= 2 ? 2 : 1,
    numTeams: Number(league?.total_rosters) || 12,
    ppr: rec === 1 ? 1 : rec === 0.5 ? 0.5 : 0,
  };
}

/** Fetches consensus ROS values for a league when a market adapter is wired; fails open to `{}`. */
export const fetchMarketFor = (market: MarketFetch | undefined, league: SleeperLeague | undefined): Promise<MarketMap> =>
  market && league ? market(marketOptsFromLeague(league)).catch(() => ({})) : Promise.resolve({});

/** Filters a full market map down to the given player ids. */
export const pickMarket = (raw: MarketMap, ids: string[]): MarketMap =>
  Object.fromEntries(ids.flatMap((id) => (raw[id] ? [[id, raw[id]]] : [])));

type FantasyCalcRow = { player?: { sleeperId?: unknown }; value?: unknown; overallRank?: unknown; positionRank?: unknown; trend30Day?: unknown };

function parseFantasyCalc(rows: unknown): MarketMap {
  if (!Array.isArray(rows)) return {};
  const out: MarketMap = {};
  for (const row of rows as FantasyCalcRow[]) {
    const id = row?.player?.sleeperId;
    if (typeof id !== 'string' || !id || typeof row?.value !== 'number' || !Number.isFinite(row.value)) continue;
    out[id] = {
      value: Math.round(row.value),
      overallRank: Number(row.overallRank) || 0,
      positionRank: Number(row.positionRank) || 0,
      trend30Day: Number(row.trend30Day) || 0,
    };
  }
  return out;
}

/** Fetches independent consensus ROS values from FantasyCalc (public API, keyed by Sleeper id); fails open to `{}`. */
export function fantasyCalcMarket(config: { url?: string; fetch?: typeof fetch; now?: () => number } = {}): MarketFetch {
  const base = config.url ?? 'https://api.fantasycalc.com';
  const doFetch = config.fetch ?? fetch;
  const now = config.now ?? Date.now;
  const cache = new Map<string, { value: MarketMap; expires: number }>();
  const inflight = new Map<string, Promise<MarketMap>>();

  async function load(opts: MarketOpts): Promise<MarketMap> {
    const q = new URLSearchParams({ isDynasty: String(opts.isDynasty), numQbs: String(opts.numQbs), numTeams: String(opts.numTeams), ppr: String(opts.ppr) });
    try {
      const res = await doFetch(`${base}/values/current?${q}`, { method: 'GET', signal: AbortSignal.timeout(MARKET_TIMEOUT_MS) });
      if (!res.ok) return {};
      return parseFantasyCalc(await res.json());
    } catch {
      return {};
    }
  }

  return (opts) => {
    const key = `${opts.isDynasty}:${opts.numQbs}:${opts.numTeams}:${opts.ppr}`;
    const hit = cache.get(key);
    if (hit && now() < hit.expires) return Promise.resolve(hit.value);
    const pending = inflight.get(key);
    if (pending) return pending;
    const p = load(opts).then((value) => {
      if (Object.keys(value).length) cache.set(key, { value, expires: now() + MARKET_TTL_MS });
      return value;
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
}

/** Compact market-rank tag for a player line, e.g. "mkt RB8 +210". */
export function marketTag(pos: string, m: MarketValue | undefined): string | undefined {
  if (!m || !m.positionRank) return undefined;
  const trend = Math.abs(m.trend30Day) >= 100 ? ` ${m.trend30Day > 0 ? '+' : ''}${Math.round(m.trend30Day)}` : '';
  return `mkt ${pos}${m.positionRank}${trend}`;
}

/** Human-friendly consensus ROS rank for cards (e.g. "RB8"), or undefined when unranked. */
export const marketRankLabel = (pos: string, m: MarketValue | undefined): string | undefined =>
  m?.positionRank ? `${pos}${m.positionRank}` : undefined;

/** Extracts a human-readable snap trajectory (e.g. "48%→82%") from a context line, if present. */
export const extractSnapTrend = (line: string | undefined): string | undefined => {
  const m = /snap (\d+%)->(\d+%)/.exec(line ?? '');
  return m ? `${m[1]}→${m[2]}` : undefined;
};

/** Extracts a human-readable playoff schedule label (e.g. "Playoffs easy #25") from a context line, if present. */
export const extractPlayoffTag = (line: string | undefined): string | undefined => {
  const m = /PO (easy|tough) (#\d+)/.exec(line ?? '');
  return m ? `Playoffs ${m[1]} ${m[2]}` : undefined;
};

/** Finds a team's game metadata in Sleeper's scores payload. */
export const scoreMeta = (scores: SleeperScore[], team: string): SleeperScoreMeta | undefined =>
  scores.find((s) => s.metadata?.home_team === team || s.metadata?.away_team === team)?.metadata;

/** Flags outdoor games with wind >= 15 mph, precipitation/storms, or freezing temps; undefined for domes or calm games. */
export function weatherAlert(scores: SleeperScore[], team: string): string | undefined {
  const g = scoreMeta(scores, team);
  if (!g) return undefined;
  const dome = String(g.stadium_details?.type ?? '').toLowerCase();
  if (dome && DOME_TYPES.has(dome)) return undefined;
  const wind = Number(g.forecast_wind_speed);
  const hi = Number(g.forecast_temp_high);
  const desc = String(g.forecast_description ?? '');
  const parts: string[] = [];
  if (Number.isFinite(wind) && wind >= 15) parts.push(`wind ${Math.round(wind)}mph`);
  const wx = BAD_WX.exec(desc)?.[1]?.toLowerCase();
  if (wx) parts.push(wx);
  if (Number.isFinite(hi) && hi <= 32) parts.push(`${Math.round(hi)}F`);
  return parts.length ? `WX ${parts.join(' ')}` : undefined;
}

/** Implied win probability from Sleeper's moneyline metadata (0-100 percentage, or American odds outside that range), e.g. "win 68%". */
export function winProbTag(scores: SleeperScore[], team: string): string | undefined {
  const ml = Number(scoreMeta(scores, team)?.moneyline?.[team]);
  if (!Number.isFinite(ml) || ml === 0) return undefined;
  const pct = ml > 0 && ml <= 100 ? ml / 100 : ml < 0 ? (-ml / (-ml + 100)) : (100 / (ml + 100));
  return `win ${Math.round(pct * 100)}%`;
}

/** Usage summary with snap trajectory (when latest game moved >= 10pp from prior avg) plus RZ targets / air yards. */
export function usageSummary(pos: string, rows: StatRow[]): string[] {
  const out: string[] = [];
  const team = sum(rows, (s) => s.tm_off_snp);
  if (team > 0 && pos !== 'K') {
    const latest = snapPctOf(rows[0]);
    const priorTeam = sum(rows.slice(1), (s) => s.tm_off_snp);
    const prior = priorTeam > 0 ? Math.round((100 * sum(rows.slice(1), (s) => s.off_snp)) / priorTeam) : null;
    if (latest !== null && prior !== null && Math.abs(latest - prior) >= 10) out.push(`snap ${prior}%->${latest}%`);
    else out.push(`snap ${Math.round((100 * sum(rows, (s) => s.off_snp)) / team)}%`);
  }
  if (pos === 'RB') out.push(`${r1(sum(rows, touchesOf) / rows.length)} tch/g`);
  if (pos === 'WR' || pos === 'TE') out.push(`${r1(sum(rows, (s) => s.rec_tgt) / rows.length)} tgt/g`);
  const rz = sum(rows, (s) => s.rec_rz_tgt);
  if (rz >= 2 && SKILL_POS.has(pos)) out.push(`${rz} rzTgt`);
  if (pos === 'WR' || pos === 'TE') {
    const air = sum(rows, (s) => s.rec_air_yd) / rows.length;
    if (air >= 70) out.push(`${Math.round(air)} air/g`);
  }
  return out;
}

/** Playoff-week schedule strength (playoffStart..17) from DvP ranks; emits only when notably easy (>=22) or tough (<=11). */
export function playoffSchedule(team: string, pos: string, schedule: SleeperGame[], week: number, playoffStart: number, ranks: Map<string, number>): string | undefined {
  if (!playoffStart || week < 9 || ranks.size < 16) return undefined;
  const start = Math.max(week, playoffStart);
  const opps = schedule
    .filter((g) => g.week >= start && g.week <= 17 && !voidGame(g.status) && (g.home === team || g.away === team))
    .map((g) => (g.home === team ? g.away : g.home));
  const vals = opps.map((o) => ranks.get(o)).filter((n): n is number => n !== undefined);
  if (!vals.length) return undefined;
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  if (avg >= 22) return `PO easy #${Math.round(avg)}`;
  if (avg <= 11) return `PO tough #${Math.round(avg)}`;
  return undefined;
}

export type BreakoutSignal = {
  playerId: string;
  snapPct: number;
  priorSnapPct: number | null;
  targets: number;
  touches: number;
  rzTargets: number;
  pts: number;
  owned: number | null;
  reason: string;
};

function breakoutScore(pos: string, snap: number, delta: number, tgt: number, tch: number, rz: number): number {
  const vol = pos === 'RB' ? tch * 2.2 : pos === 'QB' ? (snap >= 70 ? 25 : 0) : tgt * 3.2;
  return vol + Math.max(0, delta) * 0.8 + rz * 4 + (snap >= 60 ? 8 : 0);
}

function breakoutReason(pos: string, snap: number, prior: number | null, tgt: number, tch: number, rz: number, owned: number | null): string {
  const parts: string[] = [];
  if (prior !== null && snap - prior >= 15) parts.push(`snap ${prior}%->${snap}%`);
  else if (snap > 0) parts.push(`snap ${snap}%`);
  if (pos === 'RB' && tch > 0) parts.push(`${tch} tch`);
  else if (tgt > 0) parts.push(`${tgt} tgt`);
  if (rz >= 2) parts.push(`${rz} rzTgt`);
  if (owned !== null) parts.push(`${Math.round(owned)}% owned`);
  return parts.join(', ');
}

const hasVolumeBreakout = (pos: string, tch: number, tgt: number, rz: number) =>
  (pos === 'RB' && tch >= 10) || ((pos === 'WR' || pos === 'TE') && tgt >= 6) || rz >= 2;

function breakoutCandidate(
  id: string,
  s: StatRow,
  pos: string,
  priorWeeks: Array<{ week: number; stats: StatMap }>,
  owned: number | null,
  key: string,
): { score: number; row: BreakoutSignal } | null {
  const snap = snapPctOf(s) ?? 0;
  const priors = priorWeeks.map((w) => w.stats[id]).filter((x): x is StatRow => Boolean(x && (x.gp ?? 0) > 0 && (x.tm_off_snp ?? 0) > 0));
  const priorSnap = priors.length ? Math.round((100 * sum(priors, (x) => x.off_snp)) / sum(priors, (x) => x.tm_off_snp)) : null;
  const delta = priorSnap !== null ? snap - priorSnap : 0;
  const tgt = s.rec_tgt ?? 0;
  const tch = touchesOf(s);
  const rz = s.rec_rz_tgt ?? 0;
  const surge = priorSnap !== null && snap >= 50 && delta >= 15;
  const volume = (owned === null || owned < 45) && hasVolumeBreakout(pos, tch, tgt, rz);
  if (!surge && !volume) return null;
  const row: BreakoutSignal = {
    playerId: id, snapPct: snap, priorSnapPct: priorSnap, targets: tgt, touches: tch, rzTargets: rz,
    pts: r1(s[key] ?? 0), owned, reason: breakoutReason(pos, snap, priorSnap, tgt, tch, rz, owned),
  };
  return { score: breakoutScore(pos, snap, delta, tgt, tch, rz), row };
}

/** Scans unrostered NFL players in the latest stats week for hidden usage breakouts (snap surges or high volume while under-owned). */
export function scanBreakouts(
  weeks: Array<{ week: number; stats: StatMap }>,
  dump: SleeperPlayers,
  rostered: Set<string>,
  research: SleeperResearch,
  key: string,
  limit = 6,
): BreakoutSignal[] {
  const latest = weeks[0]?.stats;
  if (!latest || typeof latest !== 'object') return [];
  const priorWeeks = weeks.slice(1, 4);
  const scored: Array<{ score: number; row: BreakoutSignal }> = [];
  for (const [id, s] of Object.entries(latest)) {
    const p = dump[id];
    if (!p || !s || rostered.has(id) || p.active === false || !p.team || !p.position || !BREAKOUT_POS.has(p.position) || !((s.gp ?? 0) > 0)) continue;
    const hit = breakoutCandidate(id, s, p.position, priorWeeks, research?.[id]?.owned ?? null, key);
    if (hit) scored.push(hit);
  }
  return scored.sort((a, b) => b.score - a.score || a.row.playerId.localeCompare(b.row.playerId)).slice(0, limit).map((x) => x.row);
}

export type RosterMover = { playerId: string; direction: 'up' | 'down' | 'buy_low' | 'sell_high'; summary: string };

const volOf = (pos: string, s: StatRow) => (pos === 'RB' ? touchesOf(s) : (s.rec_tgt ?? 0));

function snapShift(id: string, pos: string, played: StatRow[]): RosterMover | null {
  const snap = snapPctOf(played[0]);
  const prior = played.slice(1, 4);
  const priorTeam = sum(prior, (x) => x.tm_off_snp);
  const priorSnap = priorTeam > 0 ? Math.round((100 * sum(prior, (x) => x.off_snp)) / priorTeam) : null;
  if (snap === null || priorSnap === null) return null;
  const unit = pos === 'RB' ? 'tch' : 'tgt';
  const latestVol = volOf(pos, played[0]);
  if (snap - priorSnap >= 15) return { playerId: id, direction: 'up', summary: `role surge: snap ${priorSnap}%->${snap}%, ${latestVol} ${unit} last wk` };
  if (priorSnap >= 50 && priorSnap - snap >= 15) {
    const caveat = snap < 20 ? ' (check injury/benching)' : '';
    return { playerId: id, direction: 'down', summary: `role drop: snap ${priorSnap}%->${snap}%, ${latestVol} ${unit} last wk${caveat}` };
  }
  return null;
}

function efficiencyShift(id: string, pos: string, played: StatRow[], key: string): RosterMover | null {
  const sample = played.slice(0, 3);
  if (sample.length < 2) return null;
  const unit = pos === 'RB' ? 'tch' : 'tgt';
  const avgPts = r1(sum(sample, (x) => x[key]) / sample.length);
  const avgVol = r1(sum(sample, (x) => volOf(pos, x)) / sample.length);
  const avgSnapTeam = sum(sample, (x) => x.tm_off_snp);
  const avgSnap = avgSnapTeam > 0 ? Math.round((100 * sum(sample, (x) => x.off_snp)) / avgSnapTeam) : 100;
  if ((pos === 'RB' ? avgVol >= 14 : avgVol >= 7) && avgPts < 9.5) {
    return { playerId: id, direction: 'buy_low', summary: `high usage (${avgVol} ${unit}/g) on only ${avgPts} ppg — positive regression` };
  }
  if (avgPts >= 15 && (avgSnap < 48 || (pos === 'RB' ? avgVol <= 8 : avgVol <= 4))) {
    return { playerId: id, direction: 'sell_high', summary: `efficiency spike (${avgPts} ppg on ${avgSnap}% snaps, ${avgVol} ${unit}/g) — regression risk` };
  }
  const prior = played.slice(1, 4);
  const priorVol = prior.length ? r1(sum(prior, (x) => volOf(pos, x)) / prior.length) : 0;
  const latestVol = volOf(pos, played[0]);
  return priorVol >= 2 && latestVol >= 7 && latestVol >= priorVol * 1.6
    ? { playerId: id, direction: 'up', summary: `volume jump: ${priorVol}->${latestVol} ${unit} last wk` }
    : null;
}

/** Scans a roster's skill players for meaningful snap/volume shifts and buy-low/sell-high usage gaps. */
export function scanRosterMovers(
  rosterIds: string[],
  weeks: Array<{ week: number; stats: StatMap }>,
  dump: SleeperPlayers,
  key: string,
): RosterMover[] {
  if (!weeks.length) return [];
  const out: RosterMover[] = [];
  for (const id of rosterIds) {
    const pos = dump[id]?.position;
    if (!pos || !SKILL_POS.has(pos)) continue;
    const played = weeks.map((w) => w.stats[id]).filter((s): s is StatRow => Boolean(s && (s.gp ?? 0) > 0));
    if (!played.length) continue;
    const mover = snapShift(id, pos, played) ?? efficiencyShift(id, pos, played, key);
    if (mover) out.push(mover);
  }
  return out;
}

export type TeamActivity = { claims: number; avgBid: number | null; maxBid: number | null; trades: number };
type Acc = Map<number, { claims: number; bids: number[]; trades: number }>;

function tallyTransaction(acc: Acc, tx: SleeperTransaction): void {
  if (tx?.status !== 'complete') return;
  const touch = (id: number) => {
    if (!acc.has(id)) acc.set(id, { claims: 0, bids: [], trades: 0 });
    return acc.get(id)!;
  };
  if (tx.type === 'trade') for (const rid of tx.roster_ids ?? []) touch(Number(rid)).trades++;
  if (tx.type !== 'waiver' && tx.type !== 'free_agent') return;
  const rawBid = tx.settings?.waiver_bid;
  const bid = tx.type === 'waiver' && typeof rawBid === 'number' && Number.isFinite(rawBid) && rawBid > 0 ? rawBid : null;
  for (const rid of tx.roster_ids ?? []) {
    const entry = touch(Number(rid));
    entry.claims++;
    if (bid !== null) entry.bids.push(bid);
  }
}

/** Summarizes recent waiver/FAAB bidding and trade activity per roster across the last 4 weeks; fails open to `{}`. */
export async function leagueActivity(client: SleeperClient, leagueId: string, week: number): Promise<Record<number, TeamActivity>> {
  if (!client.transactions) return {};
  const weeks = Array.from({ length: 4 }, (_, i) => week - i).filter((w) => w >= 1);
  const lists = await Promise.all(weeks.map((w) => client.transactions!(leagueId, w).catch(() => [])));
  const acc: Acc = new Map();
  for (const list of lists) if (Array.isArray(list)) for (const tx of list) tallyTransaction(acc, tx);
  return Object.fromEntries([...acc].map(([id, a]) => [id, {
    claims: a.claims,
    avgBid: a.bids.length ? Math.round(a.bids.reduce((x, y) => x + y, 0) / a.bids.length) : null,
    maxBid: a.bids.length ? Math.max(...a.bids) : null,
    trades: a.trades,
  }]));
}

/** Compact activity string for prompt tables (waivers or trades). */
export function activityNote(a: TeamActivity | undefined, mode: 'waivers' | 'trades'): string | undefined {
  if (!a) return undefined;
  if (mode === 'trades') return a.trades > 0 ? `${a.trades} trade${a.trades === 1 ? '' : 's'} last 4w` : undefined;
  if (!a.claims) return undefined;
  const bid = a.avgBid !== null ? `, avg $${a.avgBid} max $${a.maxBid}` : '';
  return `${a.claims} claim${a.claims === 1 ? '' : 's'} last 4w${bid}`;
}
