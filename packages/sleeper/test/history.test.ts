import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildEvidence } from '@quack/judge';
import {
  buildHistoryCard, buildHistoryFacts, DEFINITIONS, historyDeclaration, historyInputsOf, historyKey, historyWorkflow, verdictOf,
  type HistoryCard,
} from '../src/index.ts';
import type { HistoryDecision } from '../src/history/card.ts';
import { fixtureClient, loadFixture, runCardWorkflow, withSleeperApp, type Fixtures } from './helpers.ts';
import { refusedRun } from './refused.ts';
import { replayed } from './replayed.ts';

const fixtures = loadFixture('history.json');
const INPUT = { league: 'H2', week: 3, owner: 'mallard' };
const clientOf = (fx: Fixtures = fixtures) => fixtureClient(fx, 0);
const factsOf = (input: Parameters<typeof buildHistoryFacts>[1] = INPUT, fx: Fixtures = fixtures) => buildHistoryFacts(clientOf(fx), input);

const decision: HistoryDecision = {
  summary: 'Two seasons in: 2025 lost two close games while leaving 21 points on the bench; 2026 is two weeks old.',
  seasons: [{ season: '2025', text: 'Efficiency 89.4%; the week 3 lineup left 11 points, and week 1 was lost by 4 to the champion.' }],
};

test('the chain walks every season, newest first, and builds record, points, ranks, efficiency and the champion from the tools', async () => {
  const f = await factsOf();
  assert.deepEqual([f.team, f.seasons.map((s) => s.season)], ['Mallard Mayhem', ['2026', '2025']]);
  const { weeks: _w, draft: _d, ...y25 } = f.seasons[1];
  assert.deepEqual(y25, { season: '2025', league_id: 'H1', in_progress: false, wins: 2, losses: 1, ties: 0, pf: 177, pa: 158, pf_rank: 2, pa_rank: 2, eff: 89.4, left_total: 21, close_losses: 1, champion: 'teal' });
  assert.deepEqual([f.seasons[0].in_progress, f.seasons[0].champion, f.seasons[0].draft], [true, null, null]);
});

test('weekly hindsight solves the best legal lineup, counts regular-season weeks only, and flags a loss by under ten as close', async () => {
  const f = await factsOf();
  assert.deepEqual(f.seasons[1].weeks.map((w) => [w.week, w.result, w.started, w.best, w.left, w.opp, w.close_loss]), [[1, 'L', 64, 70, 6, 68, true], [2, 'W', 55, 59, 4, 50, false], [3, 'W', 58, 69, 11, 40, false]]);
  assert.equal(f.seasons[1].weeks.length, 3, 'the week 4 playoff matchup does not count');
  assert.deepEqual(f.seasons[0].weeks.map((w) => w.week), [1, 2], 'weeks Sleeper has no matchups for are skipped, not errors');
});

test('reach and steal use one rule: position-rank gap of five between drafted-as and finish', async () => {
  const f = await factsOf();
  assert.deepEqual(f.seasons[1].draft!.map((p) => [p.player.pos, p.drafted_as, p.finished, p.verdict]), [['RB', 1, 2, 'as_expected'], ['WR', 1, 7, 'reach'], ['WR', 7, 1, 'steal']]);
  assert.deepEqual([[1, 5], [1, 6], [6, 1], [7, 3], [0, 4], [3, 0]].map(([d, f]) => verdictOf(d, f)), ['as_expected', 'reach', 'steal', 'as_expected', 'unknown', 'unknown']);
  assert.match(f.definitions.reach_steal, /5 or more ranks below the draft rank is a reach/);
});

test('a season the owner did not play is skipped, and a league with none fails', async () => {
  const gone = { ...fixtures, '/v1/league/H1/rosters': (fixtures['/v1/league/H1/rosters'] as Array<{ roster_id: number }>).filter((r) => r.roster_id !== 1) };
  assert.deepEqual((await factsOf(INPUT, gone)).seasons.map((s) => s.season), ['2026']);
  await assert.rejects(factsOf({ ...INPUT, owner: 'nobody' }), /no team for nobody/);
});

test('the card is the figures plus the model notes by season; a note for a season that was not reviewed fails the card step', async () => {
  const f = await factsOf();
  const c = buildHistoryCard(f, decision);
  assert.deepEqual([c.kind, c.seasons.map((s) => [s.season, s.note === null])], ['history', [['2026', true], ['2025', false]]]);
  assert.deepEqual(c.definitions, DEFINITIONS);
  assert.throws(() => buildHistoryCard(f, { ...decision, seasons: [{ season: '1999', text: 'x' }] }), /season 1999, which was not reviewed/);
  assert.throws(() => buildHistoryCard(f, { ...decision, seasons: [decision.seasons[0], decision.seasons[0]] }), /twice/);
});

test('a note names the picks it discusses and the card shows their figures from the draft; a pick the draft lacks fails the card step', async () => {
  const f = await factsOf();
  const pick = f.seasons[1].draft![1];
  const c = buildHistoryCard(f, { ...decision, seasons: [{ ...decision.seasons[0], picks: [pick.pick, pick.pick] }] });
  assert.deepEqual(c.seasons[1].cited, [pick], 'the pick, its ranks and its verdict, once');
  assert.deepEqual(c.seasons[0].cited, []);
  assert.throws(() => buildHistoryCard(f, { ...decision, seasons: [{ ...decision.seasons[0], picks: [999] }] }), /cited pick 999 in season 2025, which has no such pick/);
  assert.throws(() => buildHistoryCard(f, { ...decision, seasons: [{ season: '2026', text: 'x', picks: [1] }] }), /season 2026, which has no draft grade/);
});

test('a row\'s judge evidence carries that season\'s figures and its note; a season with no note has no row', async () => {
  const f = await factsOf();
  const ev = buildEvidence(historyDeclaration, historyInputsOf(f, JSON.stringify(buildHistoryCard(f, decision)))).evidence;
  assert.deepEqual([ev.row.map((u) => u.id), ev.notes.map((u) => u.id)], [['row season2025'], ['notes season2025']]);
  const row = ev.row[0].state.row as unknown as { figures: { record: string; weeks: unknown[]; draft: Array<{ verdict: string }> }; note: string };
  assert.deepEqual([row.figures.record, row.figures.weeks.length, row.figures.draft.map((p) => p.verdict), row.note], ['2-1', 3, ['as_expected', 'reach', 'steal'], decision.seasons[0].text]);
  assert.deepEqual(ev.notes[0].state, { row: { season: '2025', note: decision.seasons[0].text } });
});

test('the workflow seals a history card whose figures are the tools and the judge passes it', async () => {
  const { sealed, verdict, judged, record } = await runCardWorkflow({
    workflow: historyWorkflow({ client: clientOf(), now: () => 0 }),
    input: INPUT,
    decision,
    instructions: 'You are the history analyst.',
    prefix: 'quack-history-',
    pitfall: /one week, one bust|equate lineup efficiency/,
  });
  assert.deepEqual(await replayed(record, sealed), historyInputsOf(await factsOf(), sealed.content), 'the recording rebuilds the inputs the judge read');
  const c = JSON.parse(sealed.content) as HistoryCard;
  assert.deepEqual([c.kind, c.seasons.map((s) => s.season), c.seasons[1].draft!.length], ['history', ['2026', '2025'], 3]);
  assert.deepEqual([verdict.rubric, verdict.gatesFailed, verdict.passed], ['sleeper.history@5', [], true]);
  assert.ok(judged.some((q) => /schedule luck/.test(q)));
});

test('the history job starts on demand under the week key, and is never scheduled', async () => {
  await withSleeperApp({ client: clientOf(), distributorUrl: 'http://d', owner: 'mallard', league: 'H2', now: () => new Date(0) }, async ({ client, calls }) => {
    const first = await client.post('/jobs/history/runs');
    assert.deepEqual([first.status, first.json], [202, { sessionKey: 'sleeper:H2:3:history' }]);
    assert.equal(calls[0].url, 'http://d/sessions/sleeper%3AH2%3A3%3Ahistory/invocations?workflow=sleeper.history');
    assert.deepEqual(JSON.parse(String(calls[0].body.input)), INPUT);
    assert.equal((await client.get('/jobs/history/runs')).status, 405);
    assert.equal(calls.length, 1);
    assert.equal(historyKey('H2', 3), 'sleeper:H2:3:history');
  });
});

test('a model host refusing the history call fails the card step with the host\'s error', async () => {
  const { outcome, failed } = await refusedRun(historyWorkflow({ client: clientOf(), now: () => 0 }), INPUT);
  assert.equal(outcome.status, 'failed');
  assert.deepEqual([failed?.name, failed?.error], ['card', 'step card: model call failed: 503 no slot free']);
});
