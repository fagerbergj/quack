import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { buildEvidence } from '@quack/judge';
import { tempDirs } from '@quack/sdk/testing';
import {
  buildFinderCard, liveLeague, buildTradeFacts, finderKey, finderRun, finderWorkflow, registerFinderSchedules, tradeDeclaration, tradeInputsOf, tradeRubric,
  type FinderCard,
} from '../src/index.ts';
import type { FinderDecision } from '../src/trades/card.ts';
import { dealable } from '../src/trades/facts.ts';
import { newsFor } from '../src/news.ts';
import { fixtureClient, loadFixture, runCardWorkflow, withSchedules, withSleeperApp, type Fixtures } from './helpers.ts';
import { refusedRun } from './refused.ts';
import { replayed } from './replayed.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const fixtures = loadFixture('trades.json');
const AT = Date.parse('2026-11-06T15:00:00Z');
const FINDER = { league: 'L1', week: 9, owner: 'mallard' };

const clientOf = (fx: Fixtures = fixtures) => fixtureClient(fx, AT);
const snapshotOf = (fx: Fixtures = fixtures) => (league: string) => liveLeague(clientOf(fx), league);
const factsOf = async (input: Parameters<typeof buildTradeFacts>[2] = FINDER) => buildTradeFacts({ client: clientOf() }, await snapshotOf()('L1'), input);

const item = { title: 'Depth chart report', url: 'https://www.nfl.com/n', date: new Date(AT - 5 * 3_600_000).toISOString() };
const finderDecision: FinderDecision = {
  suggestions: [{ partner: 3, give: '110', get: '411', partner_need: 'needs WR', note: 'Pintail Pride is 2-6 and short at WR; Tom Tail is their third tight end.' }],
  summary: 'Offer Bo Bench to Pintail Pride for Tom Tail.',
};

test('no trade check is a code gate: the card builder already fixes the sides and figures', () => {
  assert.deepEqual(tradeRubric.criteria.flatMap((k) => k.checks).filter((k) => k.weight === 'gate' || k.code).map((k) => k.id), []);
});

test('the partner table holds record, standing, stance, needs and surplus from the recorded week', async () => {
  const f = await factsOf();
  assert.deepEqual([f.teams, f.playoffTeams], [3, 2]);
  assert.deepEqual([f.mine.rank, f.mine.stance, f.mine.surplus, f.mine.needs], [2, 'contender', ['110'], { TE: 1 }]);
  assert.deepEqual(f.partners.map((p) => [p.rosterId, p.record, p.rank, p.stance, p.surplus]), [[2, '6-2', 1, 'contender', ['400']], [3, '2-6', 3, 'rebuilder', ['411']]]);
  assert.deepEqual(f.partners[1].needs, { RB: 3, WR: 2, K: 1, DEF: 1 });
  assert.equal(f.partners[0].players['400'].role, 'bench');
});

test('a starter on bye is kept, not surplus, and the deal swing is by worth, not this week\'s projection', async () => {
  const proj = fixtures['/v1/projections/nfl/regular/2026/9'] as Record<string, unknown>;
  const fx = { ...fixtures, '/v1/projections/nfl/regular/2026/9': { ...proj, '300': { pts_ppr: 0 } }, '/v1/stats/nfl/regular/2026': { '300': { gp: 10, pts_ppr: 178.1 }, '400': { gp: 10, pts_ppr: 61 } } };
  const f = await buildTradeFacts({ client: clientOf(fx) }, await snapshotOf(fx)('L1'), FINDER);
  assert.deepEqual(f.partners[0].surplus, ['400']);
  const c = buildFinderCard(f, { suggestions: [{ partner: 2, give: '110', get: '400', partner_need: 'needs WR', note: 'x' }], summary: 'x' }, {});
  assert.deepEqual(c.suggestions[0].delta, { you: 3, partner: -3 });
});

test('the finder card carries the tools figures and the swing, with news attached by code for both players', async () => {
  const f = await factsOf();
  const c = buildFinderCard(f, finderDecision, { '110': [item], '411': [] });
  assert.deepEqual(c.suggestions.map((s) => [s.rank, s.partner.team, s.give.id, s.give.proj, s.get.id, s.get.proj, s.delta, s.partner_need]), [[1, 'Pintail Pride', '110', 3.1, '411', 2.8, { you: -0.3, partner: 0.3 }, 'needs WR']]);
  assert.deepEqual(c.suggestions[0].news.map((n) => [n.player, n.url]), [['Bo Bench', item.url]]);
  assert.equal(buildFinderCard(f, { suggestions: [], summary: 'x' }, {}).summary, 'No deals: no partner has a surplus player this team needs.');
});

test('a bad finder decision fails the card step instead of reaching the judge', async () => {
  const f = await factsOf();
  const s = finderDecision.suggestions[0];
  const build = (suggestions: FinderDecision['suggestions']) => buildFinderCard(f, { ...finderDecision, suggestions }, {});
  assert.throws(() => build([s, { ...s, give: '104' }, { ...s, give: '105' }, { ...s, give: '106' }]), /4 deals, at most 3/);
  assert.throws(() => build([s, { ...s, partner: 2, get: '400' }]), /same player in two deals/);
  assert.throws(() => build([{ ...s, partner: 9 }]), /not a partner/);
  assert.throws(() => build([{ ...s, get: '203' }]), /not surplus on Pintail Pride/);
  assert.throws(() => build([{ ...s, give: '200' }]), /200, who is not on your team/);
});

test('the news check reads each row\'s news and designations; the partner check reads each suggestion with its partner row', async () => {
  const f = await factsOf();
  const c = buildFinderCard(f, finderDecision, { '110': [item] });
  const ev = buildEvidence(tradeDeclaration, tradeInputsOf(f, JSON.stringify(c))).evidence;
  const row = ev.news[0].state.row as unknown as { deal: Record<string, unknown>; news: unknown[]; designations: Record<string, string>; league_teams: number; partner: Record<string, unknown> };
  assert.deepEqual(Object.keys(row), ['deal', 'news', 'designations', 'league_teams', 'you', 'partner']);
  assert.deepEqual(Object.keys(row.partner), ['team', 'record', 'stance', 'needs', 'surplus']);
  assert.deepEqual([row.news.length, Object.keys(row.designations), row.league_teams, row.partner.stance, row.partner.surplus], [1, ['Bo Bench', 'Tom Tail'], 3, 'rebuilder', ['411']]);
  const s = ev.suggestions[0].state.suggestion as { partner: Record<string, unknown>; note: string };
  assert.deepEqual(Object.keys(s.partner), ['team', 'record', 'stance', 'needs', 'bye_holes']);
  assert.deepEqual([s.partner.team, s.partner.needs, s.note], ['Pintail Pride', { RB: 3, WR: 2, K: 1, DEF: 1 }, finderDecision.suggestions[0].note]);
  assert.deepEqual(buildEvidence(tradeDeclaration, tradeInputsOf(f, JSON.stringify(buildFinderCard(f, finderDecision, {})))).evidence.news, []);
});

test('news is searched once per player and skipped when there is no source', async () => {
  const f = await factsOf();
  const searched: string[] = [];
  const players = [f.mine.players['110'], f.partners[1].players['411'], f.mine.players['110']];
  assert.deepEqual(Object.keys(await newsFor(async (p) => (searched.push(p.name), [item]), players, AT)), ['110', '411']);
  assert.deepEqual(searched, ['Bo Bench', 'Tom Tail']);
  assert.deepEqual(await newsFor(undefined, players, AT), {});
});

const deps = (news?: (p: { name: string }) => Promise<unknown[]>) => ({ client: clientOf(), now: () => AT, news: news as never });

test('without a news source the finder verdict has no news to score', async () => {
  const { verdict, record, sealed } = await runCardWorkflow({ workflow: finderWorkflow(deps()), input: FINDER, decision: finderDecision, instructions: 'You are the trade finder.', prefix: 'quack-trades-' });
  assert.deepEqual(await replayed(record, sealed), tradeInputsOf(await factsOf(), sealed.content), 'the recording rebuilds the inputs the judge read');
  assert.equal(verdict.passed, true);
  assert.deepEqual(verdict.checks.filter((k) => k.id === 'news_per_traded_player').map((k) => [k.units, k.met]), [[0, null]]);
});

test('the finder searches news once for every player a deal may name, gives it to the model before it decides, and seals a ranked card', async () => {
  const searched: string[] = [];
  const asked: string[] = [];
  const { sealed, verdict, record } = await runCardWorkflow({
    workflow: finderWorkflow(deps(async (p) => (searched.push(p.name), [{ ...item, title: `${p.name} report` }]))),
    input: FINDER,
    decision: finderDecision,
    instructions: 'You are the trade finder.',
    prefix: 'quack-trades-',
    onDecide: (prompt) => asked.push(prompt),
  });
  assert.deepEqual(await replayed(record, sealed), tradeInputsOf(await factsOf(), sealed.content), 'the recording rebuilds the inputs the judge read');
  const c = JSON.parse(sealed.content) as FinderCard;
  const dealt = dealable(await factsOf()).map((p) => p.name);
  assert.deepEqual([...searched].sort(), [...dealt].sort(), 'each dealable player once, before the decision');
  assert.ok(searched.includes('Bo Bench') && searched.includes('Tom Tail'));
  assert.match(asked[0], /\[Tom Tail report\]\(https:\/\/www\.nfl\.com/, 'the decision prompt carries the news');
  assert.deepEqual([c.kind, c.suggestions.map((s) => s.get.name), c.suggestions[0].news.map((n) => n.player)], ['trade-finder', ['Tom Tail'], ['Bo Bench', 'Tom Tail']]);
  assert.deepEqual([verdict.rubric, verdict.gatesFailed, verdict.passed], ['sleeper.trade@7', [], true]);
  assert.ok(verdict.checks.some((k) => k.id === 'news_per_traded_player'));
});

test('the weekly finder run starts two hours after waivers process and stays useful a week; a league without a processing day has none', () => {
  const real = { waiver_day_of_week: 2, daily_waivers: 0 };
  const run = finderRun(AT, real)!;
  assert.deepEqual([new Date(run.at).toISOString(), new Date(run.deadline).toISOString()], ['2026-11-11T10:00:00.000Z', '2026-11-18T10:00:00.000Z']);
  assert.equal(finderRun(AT, {}), null);
  assert.equal(finderRun(AT, undefined), null);
  assert.equal(finderKey('L1', 9), 'sleeper:L1:9:trade-finder');
});

test('the schedules service lists the finder run once however often it registers, under the week session key', async () => {
  await withSchedules(async ({ url, list }) => {
    const now = () => AT;
    await registerFinderSchedules({ url }, clientOf(), 'L1', 'mallard', now);
    const ids = await registerFinderSchedules({ url }, clientOf(), 'L1', 'mallard', now);
    assert.deepEqual(ids, ['sleeper/trade-finder/L1/2026-11-11']);
    const listed = await list();
    assert.equal(listed.length, 1);
    assert.partialDeepStrictEqual(listed[0], { id: ids[0], workflow: 'sleeper.trade-finder', times: ['2026-11-11T10:00:00.000Z'], deadline: '2026-11-18T10:00:00.000Z', sessionKey: 'sleeper:L1:9:trade-finder', input: JSON.stringify(FINDER) });
    const league = fixtures['/v1/league/L1'] as { settings: Record<string, unknown> };
    assert.deepEqual(await registerFinderSchedules({ url }, clientOf({ ...fixtures, '/v1/league/L1': { ...league, settings: { waiver_type: 0 } } }), 'L1', 'mallard', now), []);
    assert.deepEqual(await registerFinderSchedules({ url }, clientOf({ ...fixtures, '/v1/state/nfl': { ...(fixtures['/v1/state/nfl'] as Record<string, unknown>), season_type: 'off' } }), 'L1', 'mallard', now), []);
    assert.deepEqual(await registerFinderSchedules({ url }, clientOf({ ...fixtures, '/v1/league/L1': { ...league, settings: { ...league.settings, trade_deadline: 8 } } }), 'L1', 'mallard', now), [], 'skips scheduling once the trade deadline has passed');
    assert.deepEqual(await registerFinderSchedules({ url }, clientOf({ ...fixtures, '/v1/league/L1': { ...league, status: 'complete' } }), 'L1', 'mallard', now), [], 'skips scheduling once the league completes');
  });
});

test('the finder starts on demand under the week key', async () => {
  await withSleeperApp({ client: clientOf(), distributorUrl: 'http://d', owner: 'mallard', league: 'L1', now: () => new Date(AT) }, async ({ client, calls }) => {
    const finder = await client.post('/jobs/trade-finder/runs');
    assert.deepEqual([finder.status, finder.json], [202, { sessionKey: 'sleeper:L1:9:trade-finder' }]);
    assert.equal(calls[0].url, 'http://d/sessions/sleeper%3AL1%3A9%3Atrade-finder/invocations?workflow=sleeper.trade-finder');
    assert.deepEqual(JSON.parse(String(calls[0].body.input)), FINDER);
    assert.equal((await client.post('/jobs/trade-finder/runs?week=x')).status, 400);
    assert.equal((await client.get('/jobs/trade-finder/runs')).status, 405);
    assert.equal(calls.length, 1);
  });
});

test('a model host refusing the finder call fails the card step with the host\'s error', async () => {
  const { outcome, failed } = await refusedRun(finderWorkflow(deps()), FINDER);
  assert.equal(outcome.status, 'failed');
  assert.deepEqual([failed?.name, failed?.error], ['card', 'step card: model call failed: 503 no slot free']);
});

test('finderWorkflow reads pinnedFactsFile without calling the live Sleeper API', async () => {
  const pinnedFile = join(dirs.make('sleeper-pinned-trades-'), 'facts.json');
  const pinned = { league: 'L1', week: 9, teams: 12, playoffTeams: 6, mine: { rosterId: 1, team: 'T', record: '5-3', rank: 3, stance: 'contender', needs: {}, byes: [], surplus: [], players: {} }, partners: [] };
  writeFileSync(pinnedFile, JSON.stringify(pinned), 'utf8');
  const throwingClient = new Proxy({}, { get: () => () => { throw new Error('live Sleeper client must not be called when pinnedFactsFile is set'); } });
  const wf = finderWorkflow({ ...deps(), client: throwingClient as never, pinnedFactsFile: pinnedFile });
  const factsStep = wf.steps.find((s) => s.name === 'facts')!;
  assert.deepEqual(await (factsStep as { run: (c: unknown) => Promise<unknown> }).run({ input: JSON.stringify(FINDER) }), pinned);
});
