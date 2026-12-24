import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseStep } from '@earendil-works/pi-ai';
import { adapterScores, readSession } from '@quack/eval';
import { buildEvidence } from '@quack/judge';
import { replayed } from './replayed.ts';
import { createAutomationsService } from '@quack/automations';
import { Artifacts, serveApp } from '@quack/sdk';
import { openSession } from '@quack/session';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { runWorkflow, workflowExtension } from '@quack/workflows';
import {
  liveLeague, buildWaiverFacts, manifest, buildWaiversCard, createSleeperClient, createSleeperService, nextProcessing, registerWaiversSchedules, waiversDeclaration, waiversInputsOf, waiversKey, waiversRubric, waiversRun, waiversWorkflow,
  type WaiverFacts, type WaiversCard,
} from '../src/index.ts';
import { closeCalls, teamNeeds, wideOwned, worth } from '../src/waivers/facts.ts';
import type { WaiverDecision } from '../src/waivers/card.ts';
import { sleeperJudge } from './judge.ts';

type Fixtures = Record<string, unknown>;
const base = JSON.parse(readFileSync(new URL('./fixtures/waivers.json', import.meta.url), 'utf8')) as Fixtures;
const baseLeague = base['/v1/league/L1'] as { settings: Record<string, unknown> };
const AT = Date.parse('2026-11-06T15:00:00Z');
const INPUT = { league: 'L1', week: 9, owner: 'mallard' };

const faab: Fixtures = { ...base, '/v1/league/L1': { ...baseLeague, settings: { ...baseLeague.settings, waiver_type: 2 } } };

const clientOf = (fixtures: Fixtures) => createSleeperClient({
  fetch: (async (input: string) => {
    const path = new URL(input).pathname;
    return path in fixtures ? new Response(JSON.stringify(fixtures[path])) : new Response('null');
  }) as unknown as typeof fetch,
  now: () => AT,
});
const snapshotOf = (fixtures: Fixtures) => (league: string) => liveLeague(clientOf(fixtures), league);
const factsOf = async (fixtures: Fixtures = base, news?: Parameters<typeof buildWaiverFacts>[0]['news']) => buildWaiverFacts({ client: clientOf(fixtures), news }, await snapshotOf(fixtures)('L1'), INPUT, AT);

// What a good model returns: two claims against bench drops, the injured widely-owned receiver passed over.
const decision: WaiverDecision = {
  claims: [
    { add: '300', drop: '103', bid: 18, why: 'Felix Free has the lead-back role in Kansas City; Dan Dash (4.0) is a bench dead spot.' },
    { add: '302', drop: '110', bid: 5, why: 'Wally Wire covers the WR bye in week 10; Bo Bench is bench depth.' },
  ],
  passed: [{ playerId: '303', why: 'Ike Hurt is Out.' }],
  summary: 'Claim Felix Free first, then Wally Wire.',
};
const rollingDecision: WaiverDecision = { ...decision, claims: decision.claims.map(({ bid: _bid, ...c }) => c) };

const card = async (fixtures: Fixtures = base, d?: WaiverDecision) => {
  const f = await factsOf(fixtures);
  return { f, card: buildWaiversCard(f, d ?? (f.waiverType === 'faab' ? decision : rollingDecision)) };
};
const gate = async (id: string, f: WaiverFacts, c: unknown) => {
  const check = waiversRubric.criteria.flatMap((k) => k.checks).find((k) => k.id === id)!;
  const content = JSON.stringify(c);
  return check.code!(content, buildEvidence(waiversDeclaration, waiversInputsOf(f, content)).evidence);
};
const GATES = ['drop_ladder', 'widely_owned_accounted', 'no_bare_ids'];

test('facts hold the waiver context, the competition table, bucketed free agents and the roster roles from the recorded week', async () => {
  const f = await factsOf();
  assert.deepEqual([f.waiverType, f.myPriority, f.faabLeft, f.teams], ['rolling', 2, null, 3]);
  assert.deepEqual(f.table.map((t) => [t.team, t.priority, t.faabLeft]), [['Mallard Mayhem', 2, null], ['teal', 1, null], ['Pintail Pride', 3, null]]);
  assert.deepEqual(f.table[0].needs, { TE: 1 });
  assert.deepEqual(f.table[1].needs, { RB: 2, WR: 2, TE: 2, K: 1, DEF: 1 });
  assert.deepEqual(f.table[0].byes, [{ week: 10, pos: 'WR', out: 3, short: 1 }]);
  assert.deepEqual(f.buckets.RB, ['300', '301']);
  assert.deepEqual(f.buckets.WR, ['302', '303']);
  // In a 3-team league the ownership cut is 95%, so only the trending adds are marked.
  assert.deepEqual(f.widely, ['300', '302']);
  assert.ok(!('310' in f.free) && !('311' in f.free), 'a retired player and a lineman are not free agents');
  assert.deepEqual(f.free['300'], { id: '300', name: 'Felix Free', pos: 'RB', team: 'KC', inj: null, proj: 12.4, bye: null, ppg: 12, owned: 61.2, adds: 4200 });
  assert.equal(f.free['303'].inj, 'Out');
  assert.deepEqual([f.roster['101'].role, f.roster['103'].role, f.roster['106'].role], ['starter', 'bench', 'starter']);
  assert.equal(f.roster['106'].bye, 10);
});

test('FAAB shows only in a FAAB league, as what remains of the budget', async () => {
  const f = await factsOf(faab);
  assert.deepEqual([f.waiverType, f.faabLeft], ['faab', 70]);
  assert.deepEqual(f.table.map((t) => t.faabLeft), [70, 20, 100]);
  assert.equal((await factsOf()).table.every((t) => t.faabLeft === null), true);
});

test('an unknown waiver type fails the facts rather than guessing a currency', async () => {
  const odd = { ...base, '/v1/league/L1': { ...baseLeague, settings: { waiver_type: 7 } } };
  await assert.rejects(factsOf(odd), /unknown waiver_type 7/);
});

test('the card carries the tools figures, the league currency and the claim order', async () => {
  const rolling = (await card()).card;
  assert.deepEqual(rolling.candidates.map((c) => [c.rank, c.player.id, c.proj, c.owned_pct, c.adds_24h, c.drop.player.id, c.drop.role]), [[1, '300', 12.4, 61.2, 4200, '103', 'bench'], [2, '302', 11.1, 12, 150, '110', 'bench']]);
  assert.deepEqual(rolling.candidates[0].size, { kind: 'priority', position: 2, of: 3 });
  assert.deepEqual(rolling.also_checked.map((a) => a.player.id), ['303']);
  const unlisted = buildWaiversCard(await factsOf(), { ...rollingDecision, claims: [{ add: '301', drop: '103', why: 'Ron Reserve is the next back up.' }] }).candidates[0];
  assert.ok(!('adds_24h' in unlisted), 'a player off the trending list has no add count');
  const bid = (await card(faab)).card;
  assert.deepEqual(bid.candidates.map((c) => c.size), [{ kind: 'faab', bid: 18, left: 70, pct: 26 }, { kind: 'faab', bid: 5, left: 70, pct: 7 }]);
});

test('the ownership cut rises as the league shrinks, from 40% at 12 teams', () => {
  assert.deepEqual([wideOwned(12), wideOwned(10), wideOwned(16), wideOwned(3)], [40, 48, 30, 95]);
});

test('a bad decision fails the card step instead of reaching the judge', async () => {
  const f = await factsOf(faab);
  const claim = decision.claims[0];
  assert.throws(() => buildWaiversCard(f, { ...decision, claims: [{ ...claim, bid: 71 }] }), /bid 71.*70 left/);
  assert.throws(() => buildWaiversCard(f, { ...decision, claims: [{ ...claim, bid: undefined }] }), /bid undefined/);
  assert.throws(() => buildWaiversCard(f, { ...decision, claims: [{ ...claim, add: '999' }] }), /not a free agent/);
  assert.throws(() => buildWaiversCard(f, { ...decision, claims: [{ ...claim, drop: '300' }] }), /not on the roster/);
  assert.throws(() => buildWaiversCard(f, { ...decision, claims: [claim, claim] }), /more than once/);
  const rolling = await factsOf();
  assert.throws(() => buildWaiversCard(rolling, decision), /bid 18 for 300 in a rolling league, which has no bids/);
});

test('a card with no claims says so, and a pass for a player already claimed is not repeated', async () => {
  const f = await factsOf();
  assert.equal(buildWaiversCard(f, { claims: [], passed: [], summary: 'All set.' }).summary, 'No claims: nothing on the wire beats the roster.');
  const c = buildWaiversCard(f, { ...rollingDecision, passed: [{ playerId: '300', why: 'x' }, { playerId: '303', why: 'Out.' }, { playerId: 'nobody', why: 'x' }] });
  assert.deepEqual(c.also_checked.map((a) => a.player.id), ['303']);
});

test('each code gate passes the good card in either league', async () => {
  for (const fixtures of [base, faab]) {
    const { f, card: c } = await card(fixtures);
    for (const id of GATES) assert.equal((await gate(id, f, c)).met, 1, id);
  }
});

test('each drop carries its roster role and each add its bye, copied from the facts', async () => {
  const { f } = await card();
  const starter = buildWaiversCard(f, { ...rollingDecision, claims: [{ add: '300', drop: '102', why: 'Felix Free has the lead-back role.' }] });
  assert.deepEqual([starter.candidates[0].drop.role, starter.candidates[0].bye], [f.roster['102'].role, f.free['300'].bye]);
  assert.equal(starter.candidates[0].drop.role, 'starter');
});

test('drop_ladder fails a skill drop worth more over replacement than its add, naming both, by season rate when the week has no projection', async () => {
  const { f } = await card();
  // A McCaffrey: no projection this week (bye or injury) but a 15-a-game season.
  const star = { ...f, roster: { ...f.roster, '101': { ...f.roster['101'], proj: 0 } } };
  const bad = buildWaiversCard(star, { ...rollingDecision, claims: [{ add: '304', drop: '101', why: 'Tim claims the TE bye.' }] });
  const r = await gate('drop_ladder', star, bad);
  assert.equal(r.met, 0);
  assert.match(r.detail!, /RB Ray Rush \(2.6 above the best free RB\) is worth more over replacement than TE Tim Tight \(0 above the best free TE\)/);
  assert.equal((await gate('drop_ladder', f, buildWaiversCard(f, rollingDecision))).met, 1);
});

test('drop_ladder passes a dearer skill drop that is the bench player least over his replacement, and names no other drop otherwise', async () => {
  const { f } = await card();
  const set = (w: Record<string, number>) => ({ ...f, roster: Object.fromEntries(Object.entries(f.roster).map(([id, p]) => [id, p.role === 'bench' ? { ...p, proj: w[id] ?? 20, ppg: undefined } : p])) });
  const claim = (facts: WaiverFacts) => buildWaiversCard(facts, { ...rollingDecision, claims: [{ add: '304', drop: '103', why: 'Tim claims the TE bye.' }] });
  // By points Bo Bench (12) is cheaper, but over the best free player at his own position Dan Dash (0.2) is.
  const cheapest = set({ '103': 12.6, '110': 12 });
  assert.equal((await gate('drop_ladder', cheapest, claim(cheapest))).met, 1);
  const cheaper = set({ '103': 13, '110': 11.5 });
  const r = await gate('drop_ladder', cheaper, claim(cheaper));
  assert.equal(r.met, 0);
  assert.equal(r.detail, 'the drop is out of order: RB Dan Dash (0.6 above the best free RB) is worth more over replacement than TE Tim Tight (0 above the best free TE)');
});

test('a drop who is Out or on IR is worth his week, not his season rate, so he is never compared on his season rate', () => {
  const rb = { id: '1', name: 'Ray Rush', pos: 'RB', team: 'SF', proj: 0, bye: 14, ppg: 20.6 };
  assert.equal(worth({ ...rb, inj: 'IR' } as never), null);
  assert.equal(worth({ ...rb, inj: 'Out', proj: 3 } as never), 3);
  assert.equal(worth({ ...rb, inj: 'Questionable' } as never), 20.6);
});

test('empty season stats still build the facts, omit the season rate and compare on proj alone', async () => {
  const empty = { ...base, '/v1/stats/nfl/regular/2026': {} };
  const f = await factsOf(empty);
  assert.ok(Object.values(f.roster).every((p) => p.ppg === undefined));
  assert.ok(!/season/.test(JSON.stringify(f)));
  const { card: c } = await card(empty);
  assert.equal((await gate('drop_ladder', f, c)).met, 1);
  const bad = buildWaiversCard(f, { ...rollingDecision, claims: [{ add: '304', drop: '101', why: 'Tim claims the TE bye.' }] });
  assert.match((await gate('drop_ladder', f, bad)).detail!, /RB Ray Rush \(3 above the best free RB\)/);
  const none = { ...f, roster: { ...f.roster, '101': { ...f.roster['101'], proj: 0 } } };
  assert.equal((await gate('drop_ladder', none, bad)).met, 1);
  const { '/v1/stats/nfl/regular/2026': _s, ...noStats } = base;
  const gone = factsOf(noStats);
  assert.ok(Object.values((await gone).roster).every((p) => p.ppg === undefined));
});

// Week-12 and week-9 facts rebuilt from the league's recorded Sleeper data (league and team renamed), for the owner-labelled prod cards.
const real = JSON.parse(readFileSync(new URL('./fixtures/waivers-real.json', import.meta.url), 'utf8')) as { week12: WaiverFacts; week9: WaiverFacts };
const idOf = (f: WaiverFacts, name: string) => [...Object.values(f.free), ...Object.values(f.roster)].find((p) => p.name === name)!.id;
const claimsOf = (f: WaiverFacts, pairs: Array<[string, string]>) =>
  buildWaiversCard(f, { claims: pairs.map(([add, drop]) => ({ add: idOf(f, add), drop: idOf(f, drop), why: `${add} for ${drop}.` })), passed: [], summary: 'Claims.' });
const ladder = (f: WaiverFacts, pairs: Array<[string, string]>) => gate('drop_ladder', f, claimsOf(f, pairs));
const OUT = 'the drop is out of order: ';

test('drop_ladder fails the week-12 kicker claims that cost Jordyn Tyson, then Michael Mayer, to cover a kicker bye two weeks out', async () => {
  const f = real.week12;
  assert.deepEqual(await ladder(f, [['Drew Stevens', 'Jordyn Tyson']]), { met: 0, detail: `${OUT}K Drew Stevens fills no empty K slot this week, so it cannot cost WR Jordyn Tyson (1.91 above the best free WR)` });
  assert.deepEqual(await ladder(f, [['Drew Stevens', 'Michael Mayer']]), { met: 0, detail: `${OUT}K Drew Stevens fills no empty K slot this week, so it cannot cost TE Michael Mayer (2.38 below the best free TE)` });
});

test('drop_ladder fails the week-9 cards: a DEF for a bye two weeks out, and kickers costing a skill player above the cheapest one', async () => {
  const f = real.week9;
  const cheaper = (who: string) => `${who} is not the bench player least over his replacement, too dear for a K`;
  const v4 = await ladder(f, [['Drew Stevens', 'KC Concepcion Jr.'], ['New York Giants', 'Colston Loveland']]);
  const loveland = 'DEF New York Giants fills no empty DEF slot this week, so it cannot cost TE Colston Loveland (0.63 above the best free TE)';
  // With Tyson on IR out of the comparison, Concepcion is the cheapest bench player, so claim 1 now passes.
  assert.deepEqual(v4, { met: 0.5, detail: `${OUT}${loveland}` });
  const corum = cheaper('RB Blake Corum (0.71 above the best free RB)');
  assert.deepEqual(await ladder(f, [['Drew Stevens', 'Blake Corum']]), { met: 0, detail: `${OUT}${corum}` });
  const v6 = await ladder(f, [['Tyler Bass', 'Blake Corum'], ['Eddy Pineiro', 'Blake Corum'], ['New Orleans Saints', 'KC Concepcion Jr.']]);
  assert.deepEqual(v6, { met: 0, detail: `${OUT}${corum}; ${corum}; DEF New Orleans Saints fills no empty DEF slot this week, so it cannot cost WR KC Concepcion Jr. (3.19 below the best free WR)` });
});

test('drop_ladder passes a kicker into this week\'s empty slot for the spare player least over his replacement, never an only TE cover', async () => {
  // Week 9 had no kicker; KC Concepcion Jr. is the bench player least over his replacement.
  assert.deepEqual(await ladder(real.week9, [['Drew Stevens', 'KC Concepcion Jr.'], ['Tyler Bass', 'KC Concepcion Jr.']]), { met: 1, detail: undefined });
  // Week 12 with the kicker on bye this week: Blake Corum (11.55) is cheaper over replacement than Michael Mayer (7.91), the only bench TE.
  const f = { ...real.week12, table: real.week12.table.map((t) => ({ ...t, byes: [{ week: 12, pos: 'K', out: 1, short: 1 }] })) };
  assert.equal((await ladder(f, [['Drew Stevens', 'Blake Corum']])).met, 1);
  assert.deepEqual(await ladder(f, [['Drew Stevens', 'Michael Mayer']]), { met: 0, detail: `${OUT}TE Michael Mayer (2.38 below the best free TE) is the only bench TE, too dear for a K` });
});

test('drop_ladder fails any drop of a player in an IR slot (including a kicker), which holds a free slot and makes no room', async () => {
  const tyson = 'WR Jordyn Tyson is on IR, which takes no bench spot, so dropping him makes no room';
  assert.deepEqual(await ladder(real.week9, [['Tyler Bass', 'Jordyn Tyson']]), { met: 0, detail: `${OUT}${tyson}` });
  assert.deepEqual(await ladder(real.week9, [['Drew Stevens', 'Jordyn Tyson'], ['Tyler Bass', 'Jordyn Tyson']]), { met: 0, detail: `${OUT}${tyson}; ${tyson}` });
  const kicker = { ...real.week9, roster: { ...real.week9.roster, [idOf(real.week9, 'Jordyn Tyson')]: { ...real.week9.roster[idOf(real.week9, 'Jordyn Tyson')], pos: 'K' } } };
  assert.deepEqual(await ladder(kicker, [['Tyler Bass', 'Jordyn Tyson']]), { met: 0, detail: `${OUT}K Jordyn Tyson is on IR, which takes no bench spot, so dropping him makes no room` });
});

test('drop_ladder fails dropping the only active starting DEF for a skill player or unavailable DEF, while allowing bench, bye-week or active DEF-for-DEF drops', async () => {
  const { f } = await card();
  const withoutDef = Object.fromEntries(Object.entries(f.roster).filter(([, p]) => p.pos !== 'DEF'));
  const withDef: WaiverFacts = {
    ...f,
    roster: {
      ...withoutDef,
      NYG: { id: 'NYG', name: 'New York Giants', pos: 'DEF', team: 'NYG', inj: null, proj: 7, bye: 14, role: 'starter' },
    },
    free: {
      ...f.free,
      BUF: { id: 'BUF', name: 'Buffalo Bills', pos: 'DEF', team: 'BUF', inj: null, proj: 9, bye: 12, owned: 60, adds: 100 },
      DAL: { id: 'DAL', name: 'Dallas Cowboys', pos: 'DEF', team: 'DAL', inj: null, proj: 0, bye: f.week, owned: 50, adds: 50 },
      MIN: { id: 'MIN', name: 'Minnesota Vikings', pos: 'DEF', team: 'MIN', inj: 'Out', proj: 0, bye: 12, owned: 40, adds: 20 },
    },
  };
  const teForDef = buildWaiversCard(withDef, { claims: [{ add: '304', drop: 'NYG', why: 'Tim Tight fills TE.' }], passed: [], summary: 'Claim Tim Tight.' });
  const bad = await gate('drop_ladder', withDef, teForDef);
  assert.equal(bad.met, 0);
  assert.match(bad.detail!, /only active DEF this week.*leaves an empty DEF slot/);
  const activeDefSwap = buildWaiversCard(withDef, { claims: [{ add: 'BUF', drop: 'NYG', why: 'Upgrade DEF matchup.' }], passed: [], summary: 'Stream Buffalo Bills.' });
  assert.equal((await gate('drop_ladder', withDef, activeDefSwap)).met, 1, 'an active DEF replacement is allowed');
  const byeDefSwap = buildWaiversCard(withDef, { claims: [{ add: 'DAL', drop: 'NYG', why: 'Stash Dallas Cowboys.' }], passed: [], summary: 'Stash Dallas.' });
  assert.equal((await gate('drop_ladder', withDef, byeDefSwap)).met, 0, 'a bye-week DEF replacement still vacates the DEF slot');
  const outDefSwap = buildWaiversCard(withDef, { claims: [{ add: 'MIN', drop: 'NYG', why: 'Stash Minnesota.' }], passed: [], summary: 'Stash Minnesota.' });
  assert.equal((await gate('drop_ladder', withDef, outDefSwap)).met, 0, 'an unavailable DEF replacement still vacates the DEF slot');
  const onBye = { ...withDef, roster: { ...withDef.roster, NYG: { ...withDef.roster.NYG, bye: withDef.week } } };
  assert.equal((await gate('drop_ladder', onBye, teForDef)).met, 1, 'a DEF on bye this week can be dropped');
  const benched = { ...withDef, roster: { ...withDef.roster, NYG: { ...withDef.roster.NYG, role: 'bench' as const } } };
  assert.equal((await gate('drop_ladder', benched, teForDef)).met, 1, 'a bench DEF can be dropped');
});

test('no_bare_ids fails a waivers summary or reason that leaks a numeric player id', async () => {
  const { f, card: c } = await card();
  assert.equal((await gate('no_bare_ids', f, c)).met, 1);
  const leaked = await gate('no_bare_ids', f, { ...c, summary: 'Claims: 300, then 302.' });
  assert.equal(leaked.met < 1, true);
  assert.match(leaked.detail!, /raw player id/);
  const withFourDigit: WaiverFacts = {
    ...f,
    free: {
      ...f.free,
      '7553': { ...f.free['300']!, id: '7553', name: 'Sample Add' },
      '11603': { ...f.free['302']!, id: '11603', name: 'Sample Two' },
    },
  };
  assert.equal((await gate('no_bare_ids', withFourDigit, { ...c, summary: 'Claims: 7553,11603' })).met < 1, true, 'comma-adjacent raw ids fail');
  assert.equal((await gate('no_bare_ids', withFourDigit, { ...c, summary: 'Over 12,300 adds this week (300,000 total, 3.300 avg).' })).met, 1, 'thousands separators and decimals pass');
});

test('waivers card attaches optional market_rank, snap_trend, playoff_sched and breakout signals', async () => {
  const f = await factsOf();
  const rich: WaiverFacts = {
    ...f,
    market: { '300': { value: 4200, overallRank: 35, positionRank: 14, trend30Day: 200 } },
    context: { ...f.context, '300': 'L4 12/8/4/3, snap 48%->82%, 14 tch/g, PO easy #25' },
    breakouts: [{ playerId: '300', snapPct: 82, priorSnapPct: 48, targets: 3, touches: 14, rzTargets: 1, pts: 12, owned: 18, reason: 'snap 48%->82%' }],
  };
  const c = buildWaiversCard(rich, rollingDecision);
  assert.deepEqual([c.candidates[0].market_rank, c.candidates[0].snap_trend, c.candidates[0].playoff_sched, c.candidates[0].breakout], ['RB14', '48%→82%', 'Playoffs easy #25', true]);
});

test('a K or DEF bye is a hole only this week; a skill-position bye counts inside the lead time', () => {
  const p = (id: string, pos: string) => ({ id, name: id, pos, team: 'DAL', inj: null, proj: 5, bye: 14 });
  const players = [p('k', 'K'), p('w', 'WR')];
  assert.deepEqual(teamNeeds(players, ['K', 'WR'], ['K', 'WR'], 12).byes, [{ week: 14, pos: 'WR', out: 1, short: 1 }]);
  assert.deepEqual(teamNeeds(players, ['K', 'WR'], ['K', 'WR'], 14).byes.map((b) => b.pos), ['K', 'WR']);
});

test('bye_coverage skips a K hole past this week in facts recorded before it was dropped', async () => {
  const hole = (week: number) => ({ ...real.week12, table: real.week12.table.map((t) => ({ ...t, byes: [{ week, pos: 'K', out: 1, short: 1 }] })) });
  const rb = claimsOf(real.week12, [['Rhamondre Stevenson', 'Blake Corum']]);
  assert.equal((await gate('bye_coverage', hole(14), rb)).met, 0);
  assert.equal((await gate('bye_coverage', hole(12), rb)).met, 1);
});

const forgetsWire: WaiverDecision = { ...rollingDecision, claims: [rollingDecision.claims[0]], passed: [] };

test('widely_owned_accounted fails a card that neither claims nor passes over a player above the cut', async () => {
  const { f } = await card();
  const r = await gate('widely_owned_accounted', f, buildWaiversCard(f, forgetsWire));
  assert.ok(r.met < 1);
  assert.match(r.detail!, /Wally Wire/);
  assert.equal((await gate('widely_owned_accounted', f, buildWaiversCard(f, { ...forgetsWire, passed: [{ playerId: '302', why: 'No WR need.' }] }))).met, 1);
});

test('bye_coverage is absent when the claims fill every bye hole, and names an open hole', async () => {
  const { f, card: c } = await card();
  assert.deepEqual(await gate('bye_coverage', f, c), { met: 0, detail: undefined });
  // Without the WR claim the week-10 hole stays open; however the why is worded, only the claims count.
  const noWr = buildWaiversCard(f, { ...rollingDecision, claims: [rollingDecision.claims[0]] });
  assert.deepEqual(await gate('bye_coverage', f, noWr), { met: 1, detail: 'week 10 leaves 1 WR slot empty and the claims cover 0' });
  // A WR claim on bye the same week does not fill the hole.
  const sameBye = { ...c, candidates: c.candidates.map((r) => ({ ...r, bye: 10 })) };
  assert.equal((await gate('bye_coverage', f, sameBye)).met, 1);
  // Facts sealed before holes carried `short` still score the hole half, as one empty slot.
  const old = { ...f, table: f.table.map((t) => ({ ...t, byes: t.byes.map(({ short: _s, ...b }) => b) })) } as unknown as WaiverFacts;
  assert.match((await gate('bye_coverage', old, noWr)).detail!, /^week 10 leaves 1 WR slot empty and the claims cover 0$/);
});

const item = { title: 'Backfield report', url: 'https://www.nfl.com/n', date: new Date(AT - 5 * 3_600_000).toISOString() };

test('news is searched for close calls only and each row carries the links of its add and its drop, attached by code', async () => {
  const searched: string[] = [];
  const f = await factsOf(base, async (p) => (searched.push(p.name), [item]));
  const close = closeCalls(f).map((p) => p.id).sort();
  assert.deepEqual(Object.keys(f.news).sort(), close);
  assert.ok(searched.includes('Felix Free') && searched.includes('Dan Dash'));
  assert.ok(!searched.includes('Quinn Quill'), 'a starter nobody is dropping is not searched');
  const c = buildWaiversCard(f, rollingDecision);
  assert.deepEqual(c.candidates[0].news.map((n) => [n.player, n.url]), [['Felix Free', item.url], ['Dan Dash', item.url]]);
});

test('a claim\'s news check reads the card\'s row with the league currency, its news and both players\' designations', async () => {
  const f = { ...(await factsOf()), news: { '300': [item] } };
  const c = buildWaiversCard(f, rollingDecision);
  const ev = buildEvidence(waiversDeclaration, waiversInputsOf(f, JSON.stringify(c))).evidence;
  const close = ev.close[0].state.row as unknown as { row: { why: string }; news: Array<{ url: string }>; designations: Record<string, string>; waiver_type: string };
  assert.deepEqual(Object.keys(close), ['row', 'week', 'waiver_type', 'my_priority', 'faab_left', 'teams', 'news', 'designations']);
  assert.deepEqual([close.row.why, close.news.map((n) => n.url), close.designations, close.waiver_type], [c.candidates[0].why, [item.url], { 'Felix Free': 'none', 'Dan Dash': 'none' }, 'rolling']);
  // News is fetched only for close calls, so only the claim with news is asked about it; every claim is asked the rest.
  assert.deepEqual(ev.close.map((u) => u.id), ['close claim1']);
  assert.deepEqual(ev.claims.map((u) => Object.keys(u.state.claim as object)), [['rank', 'add', 'why'], ['rank', 'add', 'why']]);
});

async function runWaivers(fixtures: Fixtures, d: WaiverDecision, news?: Parameters<typeof buildWaiverFacts>[0]['news'], stale?: Fixtures) {
  const judged: string[] = [];
  const responses: FauxResponseStep[] = [
    () => fauxAssistantMessage(JSON.stringify(d)),
    ...Array.from({ length: 40 }, () => (c: { messages: Array<{ content: unknown }> }) => {
      const asked = String(c.messages.at(-1)!.content);
      if (/failed its checks/.test(asked)) return fauxAssistantMessage(JSON.stringify(d));
      judged.push(asked);
      const pitfall = /trending or ownership number given/.test(asked);
      return fauxAssistantMessage(JSON.stringify({ choice: pitfall ? 'no' : 'yes', confidence: 1, reason: 'ok' }));
    }),
  ];
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const dir = await mkdtemp(join(tmpdir(), 'quack-waivers-'));
  // `stale` stands in for a once-a-day snapshot a job must not decide from.
  const workflow = waiversWorkflow({ client: clientOf(fixtures), now: () => AT, news, ...(stale && { snapshot: snapshotOf(stale) }) } as never);
  const m = faux.getModel();
  const s = await openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id }, instructions: 'You are the waiver scout.', extensions: [...(await sleeperJudge()), workflowExtension([workflow])] } });
  try {
    const outcome = await runWorkflow(s.harness, s.root, workflow, JSON.stringify(INPUT));
    assert.equal(outcome.status, 'completed', JSON.stringify(outcome));
    const sealed = (await s.harness.snapshot(Artifacts, s.root.id, ctx))!.kinds['sleeper.cards'].versions[0];
    const verdict = sealed.verdict as { passed: boolean; rubric: string; gatesFailed: string[]; checks: Array<{ id: string; units: number; met: unknown }> };
    await s.close();
    return { sealed, judged, verdict, record: await readSession(dir) };
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('the workflow seals a rolling-league card and the judge passes it, with no news to score close calls on', async () => {
  const { sealed, judged, verdict, record } = await runWaivers(base, rollingDecision);
  assert.deepEqual(await replayed(record, sealed), waiversInputsOf(await factsOf(), sealed.content), 'the recording rebuilds the inputs the judge read');
  const c = JSON.parse(sealed.content) as WaiversCard;
  assert.deepEqual([c.kind, c.waiver_type, c.candidates.map((r) => r.player.name)], ['waivers', 'rolling', ['Felix Free', 'Wally Wire']]);
  assert.deepEqual([verdict.rubric, verdict.gatesFailed, verdict.passed], ['sleeper.waivers@11', [], true]);
  assert.deepEqual(verdict.checks.filter((k) => k.id === 'close_call_news').map((k) => [k.units, k.met]), [[0, null]]);
  assert.ok(judged.some((q) => /role and usage/.test(q)) && !judged.some((q) => /close top claim or drop/.test(q)));
});

test('the workflow seals a FAAB card with its bids, and with a news source the close calls are scored', async () => {
  const { sealed, verdict, judged, record } = await runWaivers(faab, decision, async () => [item]);
  assert.deepEqual(await replayed(record, sealed), waiversInputsOf(await factsOf(faab, async () => [item]), sealed.content), 'the recording rebuilds the inputs the judge read');
  assert.deepEqual((JSON.parse(sealed.content) as WaiversCard).candidates.map((r) => r.size.kind), ['faab', 'faab']);
  assert.deepEqual([verdict.rubric, verdict.gatesFailed, verdict.passed], ['sleeper.waivers@11', [], true]);
  assert.ok(verdict.checks.some((k) => k.id === 'close_call_news'));
  assert.ok(judged.some((q) => /close top claim or drop/.test(q)));
});

test('a recorded waivers session scores through the eval adapter from its recorded facts, and a card that skips a marked player fails a gate', async () => {
  const good = await runWaivers(base, rollingDecision);
  assert.ok(good.record.docs['sleeper.waivers.facts'], 'the facts are recorded beside the card');
  const skips = await runWaivers(base, forgetsWire);
  const [a, b] = await Promise.all([good, skips].map((r) => adapterScores(manifest.evalAdapters!, r.record)));
  assert.equal(a['sleeper.cards.code_gates_failed'], 0);
  assert.equal(b['sleeper.cards.code_gates_failed'], 1, JSON.stringify(b));
});

test('the job decides from the live rosters, not a snapshot taken earlier in the day', async () => {
  // Since the morning snapshot, teal claimed Felix Free.
  const rosters = (base['/v1/league/L1/rosters'] as Array<{ players: string[] }>).map((r, i) => (i === 1 ? { ...r, players: [...r.players, '300'] } : r));
  const live = { ...base, '/v1/league/L1/rosters': rosters };
  const d: WaiverDecision = { claims: [rollingDecision.claims[1]], passed: [], summary: 'Claim Wally Wire.' };
  const { record } = await runWaivers(live, d, undefined, base);
  const facts = record.docs['sleeper.waivers.facts'].facts as unknown as WaiverFacts;
  assert.ok(!('300' in facts.free), 'a same-day pickup is not a free agent');
  assert.deepEqual(facts.widely, ['302']);
});

// A real league's settings: Wednesday 03:00 Eastern in its processed transactions, which is 00:00 Pacific.
const REAL = { waiver_day_of_week: 2, daily_waivers: 0 };

test('the next processing time is Wednesday 03:00 ET (00:00 PT) for the real league settings, across DST; a daily league has none', () => {
  // Wednesday 3am EST, after the November change.
  assert.equal(new Date(nextProcessing(AT, REAL)!).toISOString(), '2026-11-11T08:00:00.000Z');
  // The same wall time on a Wednesday still in EDT.
  assert.equal(new Date(nextProcessing(Date.parse('2026-10-27T12:00:00Z'), REAL)!).toISOString(), '2026-10-28T07:00:00.000Z');
  assert.equal(nextProcessing(AT, { ...REAL, daily_waivers: 1 }), null);
  // At the processing instant itself the next one is a week out.
  assert.equal(new Date(nextProcessing(Date.parse('2026-11-11T08:00:00Z'), REAL)!).toISOString(), '2026-11-18T08:00:00.000Z');
});

test('the run starts 12 hours before processing and is due an hour ahead of it; a league without a processing day has none', () => {
  const run = waiversRun(AT, REAL)!;
  assert.deepEqual([new Date(run.at).toISOString(), new Date(run.deadline).toISOString()], ['2026-11-10T20:00:00.000Z', '2026-11-11T07:00:00.000Z']);
  assert.equal(waiversRun(AT, {}), null);
  assert.equal(waiversRun(AT, { daily_waivers: 1 }), null, 'daily waivers are not understood: no run rather than a guessed one');
  // Registered late, the time stays fixed: the schedules service fires a past time once, inside its deadline.
  const late = waiversRun(Date.parse('2026-11-11T02:00:00Z'), REAL)!;
  assert.deepEqual([new Date(late.at).toISOString(), new Date(late.deadline).toISOString()], ['2026-11-10T20:00:00.000Z', '2026-11-11T07:00:00.000Z']);
  assert.equal(waiversRun(AT, undefined), null);
  assert.equal(waiversKey('L1', 9), 'sleeper:L1:9:waivers');
});

test('the schedules service lists the waivers run with its session key and deadline, once however often it registers', async () => {
  const schedules = createAutomationsService({ distributorUrl: 'http://unused', dbPath: ':memory:' });
  const schedulesServer = serveApp(schedules).listen(0);
  await new Promise((r) => schedulesServer.once('listening', r));
  const url = `http://127.0.0.1:${(schedulesServer.address() as AddressInfo).port}`;
  try {
    const now = () => AT;
    await registerWaiversSchedules({ url }, clientOf(base), 'L1', 'mallard', now);
    const ids = await registerWaiversSchedules({ url }, clientOf(base), 'L1', 'mallard', now);
    assert.deepEqual(ids, ['sleeper/waivers/L1']);
    const { automations: listed } = await (await fetch(url)).json();
    assert.equal(listed.length, 1);
    assert.partialDeepStrictEqual(listed[0], { id: 'sleeper/waivers/L1', workflow: 'sleeper.waivers', times: ['2026-11-10T20:00:00.000Z'], deadline: '2026-11-11T07:00:00.000Z', sessionKey: 'sleeper:L1:9:waivers', input: JSON.stringify(INPUT) });
    const noDay = { ...base, '/v1/league/L1': { ...baseLeague, settings: { waiver_type: 0 } } };
    assert.deepEqual(await registerWaiversSchedules({ url }, clientOf(noDay), 'L1', 'mallard', now), []);
    const unknown = { ...base, '/v1/league/L1': { ...baseLeague, settings: { waiver_type: 0, daily_waivers: 1 } } };
    const logged: unknown[] = [];
    const orig = console.error;
    console.error = (m: unknown) => void logged.push(m);
    try {
      assert.deepEqual(await registerWaiversSchedules({ url }, clientOf(unknown), 'L1', 'mallard', now), []);
    } finally {
      console.error = orig;
    }
    assert.match(String(logged[0]), /league L1 has daily waivers/);
  } finally {
    schedulesServer.close();
    await schedules.stop();
  }
});

test('the waivers job starts on demand under the week session key, beside the lineup route', async () => {
  const calls: Array<{ url: string; body: { input: string; requestId: string } }> = [];
  const fake = (async (u: string, init: { body: string }) => (calls.push({ url: u, body: JSON.parse(init.body) }), new Response('{}', { status: 202 }))) as unknown as typeof fetch;
  let tick = 0;
  const service = serveApp(createSleeperService({ dbPath: ':memory:', client: clientOf(base), distributorUrl: 'http://d', owner: 'mallard', league: 'L1', fetch: fake, now: () => new Date(AT + tick++) }));
  await new Promise<void>((r) => service.listen(0, r));
  const post = (path: string, method = 'POST') => fetch(`http://127.0.0.1:${(service.address() as AddressInfo).port}${path}`, { method, headers: { authorization: 'Bearer t' } });
  try {
    const first = await post('/jobs/waivers/runs');
    assert.equal(first.status, 202);
    assert.deepEqual(await first.json(), { sessionKey: 'sleeper:L1:9:waivers' });
    await post('/jobs/waivers/runs?week=9');
    assert.equal(calls[0].url, 'http://d/sessions/sleeper%3AL1%3A9%3Awaivers/invocations?workflow=sleeper.waivers');
    assert.deepEqual(JSON.parse(calls[0].body.input), INPUT);
    assert.notEqual(calls[0].body.requestId, calls[1].body.requestId);
    assert.equal((await post('/jobs/waivers/runs?week=x')).status, 400);
    assert.equal((await post('/jobs/waivers/runs', 'GET')).status, 405);
  } finally {
    await service.stop();
  }
});

type ListedSchedule = { id: string; times: string[]; deadline?: string; sessionKey?: string; input?: string };

async function withSchedules(run: (h: { url: string; list: () => Promise<ListedSchedule[]>; clock: { at: number }; fired: string[]; tick: () => Promise<void> }) => Promise<void>) {
  const clock = { at: AT };
  const fired: string[] = [];
  const fake = (async (u: string) => (fired.push(decodeURIComponent(u)), new Response('{}'))) as unknown as typeof fetch;
  const schedules = createAutomationsService({ distributorUrl: 'http://d', dbPath: ':memory:', now: () => new Date(clock.at), fetch: fake });
  const schedulesServer = serveApp(schedules).listen(0);
  await new Promise((r) => schedulesServer.once('listening', r));
  const url = `http://127.0.0.1:${(schedulesServer.address() as AddressInfo).port}`;
  const list = async () => ((await (await fetch(url)).json()) as { automations: ListedSchedule[] }).automations;
  try {
    await run({ url, list, clock, fired, tick: () => schedules.tick() });
  } finally {
    schedulesServer.close();
    await schedules.stop();
  }
}
const register = (url: string, fixtures: Fixtures, at: number) => registerWaiversSchedules({ url }, clientOf(fixtures), 'L1', 'mallard', () => at);
const withSettings = (fx: Fixtures, settings: object, week = 9): Fixtures => {
  const league = fx['/v1/league/L1'] as { settings: Record<string, unknown> };
  return { ...fx, '/v1/state/nfl': { ...(fx['/v1/state/nfl'] as Record<string, unknown>), week }, '/v1/league/L1': { ...league, settings: { ...league.settings, ...settings } } };
};

test('re-registering after the NFL week rolls over leaves exactly one waivers entry, with the new week and input', async () => {
  await withSchedules(async ({ url, list }) => {
    await register(url, base, AT);
    await register(url, withSettings(base, {}, 10), AT + 6 * 3_600_000);
    const listed = await list();
    assert.equal(listed.length, 1);
    assert.partialDeepStrictEqual(listed[0], { id: 'sleeper/waivers/L1', sessionKey: 'sleeper:L1:10:waivers', input: JSON.stringify({ ...INPUT, week: 10 }) });
  });
});

test('a changed processing day (Wednesday to Friday) leaves exactly one entry, at the new time', async () => {
  await withSchedules(async ({ url, list }) => {
    await register(url, base, AT);
    assert.deepEqual((await list())[0].times, ['2026-11-10T20:00:00.000Z']);
    await register(url, withSettings(base, { waiver_day_of_week: 4 }), AT + 3_600_000);
    const listed = await list();
    assert.equal(listed.length, 1);
    assert.deepEqual([listed[0].id, listed[0].times, listed[0].deadline], ['sleeper/waivers/L1', ['2026-11-12T20:00:00.000Z'], '2026-11-13T07:00:00.000Z']);
  });
});

test('a run that already fired is not run again by a later registration, and the next week\'s run is still scheduled', async () => {
  await withSchedules(async ({ url, list, clock, fired, tick }) => {
    // Registered late, after the 12-hour lead began: the run starts now.
    clock.at = Date.parse('2026-11-10T21:00:00Z');
    await register(url, base, clock.at);
    await tick();
    assert.equal(fired.length, 1);
    // The six-hourly re-registration before processing must not start it again.
    clock.at = Date.parse('2026-11-11T03:00:00Z');
    assert.deepEqual(await register(url, base, clock.at), ['sleeper/waivers/L1']);
    await tick();
    assert.equal(fired.length, 1);
    // After processing the entry moves on to the next week and fires there.
    clock.at = Date.parse('2026-11-11T09:00:00Z');
    assert.deepEqual(await register(url, withSettings(base, {}, 10), clock.at), ['sleeper/waivers/L1']);
    assert.deepEqual((await list())[0].times, ['2026-11-17T20:00:00.000Z']);
    clock.at = Date.parse('2026-11-17T21:00:00Z');
    await tick();
    assert.equal(fired.length, 2);
    assert.match(fired[1], /sleeper:L1:10:waivers/);
  });
});
