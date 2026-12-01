import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activityNote,
  createSleeperClient,
  fantasyCalcMarket,
  leagueActivity,
  marketOptsFromLeague,
  marketTag,
  playoffSchedule,
  scanBreakouts,
  scanRosterMovers,
  usageSummary,
  weatherAlert,
  winProbTag,
} from '../src/index.ts';
import { closeCalls, type Facts, type PlayerFact } from '../src/lineup/facts.ts';

test('marketOptsFromLeague adapts redraft/dynasty, superflex/1QB, teams and PPR', () => {
  assert.deepEqual(
    marketOptsFromLeague({ settings: { type: 0 }, total_rosters: 10, scoring_settings: { rec: 1 }, roster_positions: ['QB', 'RB', 'WR', 'FLEX'] }),
    { isDynasty: false, numQbs: 1, numTeams: 10, ppr: 1 },
  );
  assert.deepEqual(
    marketOptsFromLeague({ settings: { type: 2 }, total_rosters: 12, scoring_settings: { rec: 0.5 }, roster_positions: ['QB', 'SUPER_FLEX', 'RB'] }),
    { isDynasty: true, numQbs: 2, numTeams: 12, ppr: 0.5 },
  );
  assert.deepEqual(marketOptsFromLeague({}), { isDynasty: false, numQbs: 1, numTeams: 12, ppr: 0 });
});

test('fantasyCalcMarket parses values by sleeperId, caches by TTL, and fails open without caching errors', async () => {
  let clock = 1_000_000;
  let calls = 0;
  let fail = false;
  const seenUrls: string[] = [];
  const doFetch = (async (u: string) => {
    calls++;
    seenUrls.push(u);
    if (fail) return new Response('down', { status: 503 });
    return new Response(JSON.stringify([
      { player: { sleeperId: '4034' }, value: 8420.4, overallRank: 3, positionRank: 2, trend30Day: 350 },
      { player: { sleeperId: '' }, value: 999 },
    ]));
  }) as unknown as typeof fetch;

  const market = fantasyCalcMarket({ url: 'http://fc.test', fetch: doFetch, now: () => clock });
  const opts = { isDynasty: false, numQbs: 1, numTeams: 10, ppr: 1 };
  const first = await market(opts);
  assert.deepEqual(first, { '4034': { value: 8420, overallRank: 3, positionRank: 2, trend30Day: 350 } });
  assert.equal(marketTag('RB', first['4034']), 'mkt RB2 +350');
  assert.equal(marketTag('RB', { value: 1000, overallRank: 90, positionRank: 25, trend30Day: 40 }), 'mkt RB25');
  assert.equal(calls, 1);

  // Cached hit inside 6h TTL.
  clock += 3 * 60 * 60_000;
  await market(opts);
  assert.equal(calls, 1);

  // Past TTL: failure returns {} and is NOT cached.
  clock += 4 * 60 * 60_000;
  fail = true;
  assert.deepEqual(await market(opts), {});
  assert.equal(calls, 2);
  fail = false;
  assert.equal((await market(opts))['4034'].positionRank, 2);
  assert.equal(calls, 3);
  assert.match(seenUrls[0], /isDynasty=false&numQbs=1&numTeams=10&ppr=1/);
});

test('weatherAlert flags wind/rain/freezing outdoors and ignores domes or calm games', () => {
  const scores = [
    { metadata: { home_team: 'BUF', away_team: 'MIA', stadium_details: { type: 'outdoor' }, forecast_wind_speed: 22, forecast_temp_high: 29, forecast_description: 'Heavy Snow' } },
    { metadata: { home_team: 'DET', away_team: 'GB', stadium_details: { type: 'dome' }, forecast_wind_speed: 25, forecast_temp_high: 15, forecast_description: 'Snow' } },
    { metadata: { home_team: 'LAR', away_team: 'SF', stadium_details: { type: 'outdoor' }, forecast_wind_speed: 8, forecast_temp_high: 72, forecast_description: 'Partly Cloudy' } },
    { metadata: { home_team: 'ARI', away_team: 'PHI', moneyline: { ARI: 35.71, PHI: 68.25 } } },
    { metadata: { home_team: 'KC', away_team: 'LV', moneyline: { KC: -250, LV: 205 } } },
  ];
  assert.equal(weatherAlert(scores, 'BUF'), 'WX wind 22mph snow 29F');
  assert.equal(weatherAlert(scores, 'MIA'), 'WX wind 22mph snow 29F');
  assert.equal(weatherAlert(scores, 'DET'), undefined);
  assert.equal(weatherAlert(scores, 'LAR'), undefined);
  assert.equal(winProbTag(scores, 'PHI'), 'win 68%', 'Sleeper percentage moneyline');
  assert.equal(winProbTag(scores, 'ARI'), 'win 36%', 'Sleeper percentage moneyline');
  assert.equal(winProbTag(scores, 'KC'), 'win 71%', 'American odds fallback');
  assert.equal(winProbTag(scores, 'LV'), 'win 33%', 'American odds fallback');
  assert.equal(winProbTag(scores, 'BUF'), undefined);
});

test('usageSummary shows snap trajectories >=10pp plus RZ targets and high air yards', () => {
  const surged = usageSummary('WR', [
    { off_snp: 54, tm_off_snp: 60, rec_tgt: 9, rec_rz_tgt: 2, rec_air_yd: 110 },
    { off_snp: 30, tm_off_snp: 60, rec_tgt: 5, rec_rz_tgt: 1, rec_air_yd: 60 },
  ]);
  assert.deepEqual(surged, ['snap 50%->90%', '7 tgt/g', '3 rzTgt', '85 air/g']);

  const steady = usageSummary('RB', [
    { off_snp: 42, tm_off_snp: 60, rush_att: 14, rec: 3, rec_rz_tgt: 0 },
    { off_snp: 40, tm_off_snp: 60, rush_att: 12, rec: 2, rec_rz_tgt: 1 },
  ]);
  assert.deepEqual(steady, ['snap 68%', '15.5 tch/g']);
});

test('playoffSchedule tags notable W15-17 schedules only in week 9+', () => {
  const ranks = new Map(Array.from({ length: 32 }, (_, i) => [`T${i + 1}`, i + 1]));
  const schedule = [
    { week: 15, home: 'AAA', away: 'T28' },
    { week: 16, home: 'T25', away: 'AAA' },
    { week: 17, home: 'AAA', away: 'T26' },
    { week: 15, home: 'BBB', away: 'T3' },
    { week: 16, home: 'BBB', away: 'T8' },
  ];
  assert.equal(playoffSchedule('AAA', 'WR', schedule, 10, 15, ranks), 'PO easy #26');
  assert.equal(playoffSchedule('BBB', 'WR', schedule, 10, 15, ranks), 'PO tough #6');
  assert.equal(playoffSchedule('AAA', 'WR', schedule, 5, 15, ranks), undefined);
});

test('scanBreakouts finds hidden unrostered snap surges and under-owned volume', () => {
  const dump = {
    b1: { position: 'RB', team: 'CHI', active: true },
    b2: { position: 'WR', team: 'TEN', active: true },
    taken: { position: 'RB', team: 'SF', active: true },
    quiet: { position: 'WR', team: 'NYJ', active: true },
  };
  const weeks = [
    {
      week: 12,
      stats: {
        b1: { gp: 1, off_snp: 48, tm_off_snp: 60, rush_att: 13, rec: 2, pts_ppr: 14.5 },
        b2: { gp: 1, off_snp: 40, tm_off_snp: 60, rec_tgt: 8, rec_rz_tgt: 2, pts_ppr: 11.2 },
        taken: { gp: 1, off_snp: 55, tm_off_snp: 60, rush_att: 18, rec: 4, pts_ppr: 22 },
        quiet: { gp: 1, off_snp: 15, tm_off_snp: 60, rec_tgt: 2, pts_ppr: 3 },
      },
    },
    {
      week: 11,
      stats: {
        b1: { gp: 1, off_snp: 18, tm_off_snp: 60, rush_att: 5, rec: 0, pts_ppr: 4 },
        b2: { gp: 1, off_snp: 36, tm_off_snp: 60, rec_tgt: 3, pts_ppr: 5 },
      },
    },
  ];
  const found = scanBreakouts(weeks, dump, new Set(['taken']), { b1: { owned: 12 }, b2: { owned: 8 } }, 'pts_ppr');
  assert.deepEqual(found.map((x) => x.playerId), ['b1', 'b2']);
  assert.match(found[0].reason, /snap 30%->80%, 15 tch/);
  assert.match(found[1].reason, /8 tgt, 2 rzTgt/);
});

test('scanRosterMovers flags role surges, role drops, buy-low volume and sell-high efficiency', () => {
  const dump = {
    up: { position: 'WR', team: 'DAL' },
    down: { position: 'RB', team: 'LV' },
    buy: { position: 'WR', team: 'NYG' },
    sell: { position: 'TE', team: 'KC' },
  };
  const weeks = [
    {
      week: 12,
      stats: {
        up: { gp: 1, off_snp: 52, tm_off_snp: 60, rec_tgt: 8, pts_ppr: 15 },
        down: { gp: 1, off_snp: 24, tm_off_snp: 60, rush_att: 6, rec: 1, pts_ppr: 6 },
        buy: { gp: 1, off_snp: 54, tm_off_snp: 60, rec_tgt: 9, pts_ppr: 7.5 },
        sell: { gp: 1, off_snp: 22, tm_off_snp: 60, rec_tgt: 3, pts_ppr: 17 },
      },
    },
    {
      week: 11,
      stats: {
        up: { gp: 1, off_snp: 30, tm_off_snp: 60, rec_tgt: 4, pts_ppr: 8 },
        down: { gp: 1, off_snp: 48, tm_off_snp: 60, rush_att: 15, rec: 2, pts_ppr: 14 },
        buy: { gp: 1, off_snp: 54, tm_off_snp: 60, rec_tgt: 8, pts_ppr: 8.1 },
        sell: { gp: 1, off_snp: 24, tm_off_snp: 60, rec_tgt: 3, pts_ppr: 16 },
      },
    },
  ];
  const movers = scanRosterMovers(['up', 'down', 'buy', 'sell'], weeks, dump, 'pts_ppr');
  assert.deepEqual(movers.map((m) => [m.playerId, m.direction]), [
    ['up', 'up'],
    ['down', 'down'],
    ['buy', 'buy_low'],
    ['sell', 'sell_high'],
  ]);
});

test('leagueActivity summarizes 4-week FAAB bids, claims and trades and formats activity notes', async () => {
  const txByWeek: Record<string, unknown> = {
    '/v1/league/L1/transactions/12': [
      { status: 'complete', type: 'waiver', roster_ids: [2], settings: { waiver_bid: 24 } },
      { status: 'complete', type: 'trade', roster_ids: [2, 3] },
      { status: 'failed', type: 'waiver', roster_ids: [2], settings: { waiver_bid: 99 } },
    ],
    '/v1/league/L1/transactions/11': [
      { status: 'complete', type: 'waiver', roster_ids: [2], settings: { waiver_bid: 10 } },
      { status: 'complete', type: 'free_agent', roster_ids: [3] },
    ],
  };
  const client = createSleeperClient({
    fetch: (async (u: string) => {
      const path = new URL(u).pathname;
      return path in txByWeek ? new Response(JSON.stringify(txByWeek[path])) : new Response('[]');
    }) as unknown as typeof fetch,
  });
  const act = await leagueActivity(client, 'L1', 12);
  assert.deepEqual(act[2], { claims: 2, avgBid: 17, maxBid: 24, trades: 1 });
  assert.deepEqual(act[3], { claims: 1, avgBid: null, maxBid: null, trades: 1 });
  assert.equal(activityNote(act[2], 'waivers'), '2 claims last 4w, avg $17 max $24');
  assert.equal(activityNote(act[2], 'trades'), '1 trade last 4w');
  assert.equal(activityNote(act[3], 'waivers'), '1 claim last 4w');
});

test('lineup closeCalls triggers on market rank disagreement, weather alert and snap surges beyond Sleeper proj gap', () => {
  const mk = (id: string, proj: number): PlayerFact => ({ id, name: id, pos: 'WR', team: 'KC', inj: null, proj, game: { opponent: 'LV', home: true, kickoff: null, locked: false, status: 'pre_game' } });
  const f: Facts = {
    league: 'L1', week: 12, team: 'T', record: '6-5', opponent: 'O',
    slots: ['WR1', 'WR2'], current: { WR1: 'a', WR2: 'b' }, open: ['WR1', 'WR2'],
    players: { a: mk('a', 18), b: mk('b', 16), mktBench: mk('mktBench', 10), surgeBench: mk('surgeBench', 10), farBench: mk('farBench', 8) },
    candidates: { WR1: ['a', 'b', 'mktBench', 'surgeBench', 'farBench'], WR2: ['a', 'b', 'mktBench', 'surgeBench', 'farBench'] },
    baseline: [], oppProj: null, news: {},
    context: { surgeBench: 'L4 12/5/4/3, snap 45%->75%, 6 tgt/g' },
    market: { b: { value: 3000, overallRank: 50, positionRank: 20, trend30Day: 0 }, mktBench: { value: 5500, overallRank: 20, positionRank: 8, trend30Day: 200 } },
    weather: { a: 'WX wind 20mph rain' },
  };
  const close = closeCalls(f).map((p) => p.id).sort();
  assert.ok(close.includes('a'), 'weather alert triggers close call');
  assert.ok(close.includes('mktBench'), 'higher consensus market value triggers close call even 6 pts below Sleeper proj');
  assert.ok(close.includes('surgeBench'), 'snap surge >=15pp triggers close call');
  assert.ok(!close.includes('farBench'), 'low proj without market/weather/surge stays out');
});
