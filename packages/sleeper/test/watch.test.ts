import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { checkedSettings, inProcessFetch, type DomainEvent } from '@quack/sdk';
import type { SleeperClient } from '../src/ports.ts';
import { createSleeperService } from '../src/service.ts';
import { settingsProblems, type SleeperSettings } from '../src/settings.ts';

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups.reverse()) fn(); });

test('sleeper settings validate optional pollIntervalMs', () => {
  assert.deepEqual(checkedSettings<SleeperSettings>('sleeper', { league: '123', owner: 'me', pollIntervalMs: 900_000 }, settingsProblems), { league: '123', owner: 'me', pollIntervalMs: 900_000 });
  assert.throws(() => checkedSettings('sleeper', { league: '123', pollIntervalMs: -5 }, settingsProblems), /pollIntervalMs/);
});

test('Sleeper watcher seeds silently on first sync and emits week changes, new transactions, and owner injury flips', async () => {
  let week = 5;
  const txs: Array<Record<string, unknown>> = [{ transaction_id: 'tx-old', type: 'waiver', status: 'complete', roster_ids: [1], adds: { p1: 1 } }];
  let injuryStatus: string | null = null;

  const client: SleeperClient = {
    state: async () => ({ season: '2026', week, season_type: 'regular' }),
    league: async () => ({}),
    users: async () => [{ user_id: 'u1', username: 'jffagerberg', display_name: 'Jason' }],
    rosters: async () => [{ roster_id: 2, owner_id: 'u1', players: ['p1'] }],
    matchups: async () => [],
    draftPicks: async () => [],
    winnersBracket: async () => [],
    seasonStats: async () => ({}),
    projections: async () => ({}),
    schedule: async () => [],
    scores: async () => [],
    players: async () => ({ p1: { full_name: 'Bijan Robinson', position: 'RB', team: 'ATL', injury_status: injuryStatus } }),
    trending: async () => [],
    stats: async () => ({}),
    research: async () => ({}),
    transactions: async () => [...txs],
  };

  const emitted: DomainEvent[] = [];
  const svc = createSleeperService({
    dbPath: ':memory:',
    client,
    league: 'lg1',
    owner: 'jffagerberg',
    now: () => new Date('2026-10-10T12:00:00Z'),
    emit: (ev) => emitted.push(ev),
  });
  cleanups.push(() => { void svc.stop(); });
  const req = inProcessFetch((r, s) => svc.handle(r, s));

  // First sync seeds current week, existing transaction, and healthy roster without emitting.
  const first = await (await req('http://sleeper.local/sync', { method: 'POST' })).json();
  assert.deepEqual(first, { weekChanged: false, transactions: 0, injuries: 0 });
  assert.equal(emitted.length, 0);

  // Advance week, add a trade involving the owner, and flip the rostered player to Questionable.
  week = 6;
  txs.push({ transaction_id: 'tx-trade', type: 'trade', status: 'complete', roster_ids: [2, 4], adds: { p2: 2 }, drops: { p3: 2 } });
  injuryStatus = 'Questionable';
  const second = await (await req('http://sleeper.local/sync', { method: 'POST' })).json();
  assert.deepEqual(second, { weekChanged: true, transactions: 1, injuries: 1 });
  assert.deepEqual(emitted.map((e) => e.type), ['sleeper.nfl.week_changed', 'sleeper.transaction.created', 'sleeper.player.injury_changed']);
  assert.equal(emitted[0]!.data.previousWeek, 5);
  assert.equal(emitted[0]!.data.week, 6);
  assert.equal(emitted[1]!.data.involvesOwner, true);
  assert.equal(emitted[1]!.data.type, 'trade');
  assert.equal(emitted[2]!.data.playerName, 'Bijan Robinson');
  assert.equal(emitted[2]!.data.fromStatus, 'Healthy');
  assert.equal(emitted[2]!.data.toStatus, 'Questionable');

  // Repeat sync emits nothing more.
  const third = await (await req('http://sleeper.local/sync', { method: 'POST' })).json();
  assert.deepEqual(third, { weekChanged: false, transactions: 0, injuries: 0 });
});

test('Sleeper watcher handles off-season seeding, season_type phase transitions, and same-week injury status return', async () => {
  let seasonType = 'off';
  let week = 0;
  let nowMs = Date.parse('2026-08-01T12:00:00Z');
  let injuryStatus: string | null = null;
  const txs: Array<Record<string, unknown>> = [{ transaction_id: 'tx-w1-pre', type: 'waiver', status: 'complete', roster_ids: [1] }];

  const client: SleeperClient = {
    state: async () => ({ season: '2026', week, season_type: seasonType }),
    league: async () => ({}),
    users: async () => [{ user_id: 'u1', username: 'me', display_name: 'Me' }],
    rosters: async () => [{ roster_id: 2, owner_id: 'u1', players: ['p1'] }],
    matchups: async () => [],
    draftPicks: async () => [],
    winnersBracket: async () => [],
    seasonStats: async () => ({}),
    projections: async () => ({}),
    schedule: async () => [],
    scores: async () => [],
    players: async () => ({ p1: { full_name: 'Player One', position: 'WR', team: 'KC', injury_status: injuryStatus } }),
    trending: async () => [],
    stats: async () => ({}),
    research: async () => ({}),
    transactions: async () => [...txs],
  };

  const emitted: DomainEvent[] = [];
  const svc = createSleeperService({ dbPath: ':memory:', client, league: 'lg2', owner: 'me', now: () => new Date(nowMs), emit: (ev) => emitted.push(ev) });
  cleanups.push(() => { void svc.stop(); });

  // Off-season first sync (week 0) seeds week/injuries without seeding transactions.
  assert.deepEqual(await svc.sync(), { weekChanged: false, transactions: 0, injuries: 0 });

  // Entering pre-season week 1 seeds transactions silently instead of flooding pre-existing ones.
  seasonType = 'pre';
  week = 1;
  nowMs += 60_000;
  assert.deepEqual(await svc.sync(), { weekChanged: true, transactions: 0, injuries: 0 });

  // Transitioning pre week 1 -> regular week 1 still emits a distinct week_changed event.
  seasonType = 'regular';
  week = 1;
  nowMs += 60_000;
  assert.deepEqual(await svc.sync(), { weekChanged: true, transactions: 0, injuries: 0 });
  assert.notEqual(emitted[0]!.id, emitted[1]!.id);

  // Returning to Questionable after Healthy in the same week produces a distinct event id.
  injuryStatus = 'Questionable';
  nowMs += 60_000;
  await svc.sync();
  injuryStatus = null;
  nowMs += 60_000;
  await svc.sync();
  injuryStatus = 'Questionable';
  nowMs += 60_000;
  await svc.sync();
  const injuryEvents = emitted.filter((e) => e.type === 'sleeper.player.injury_changed');
  assert.equal(injuryEvents.length, 3);
  assert.notEqual(injuryEvents[0]!.id, injuryEvents[2]!.id);
});
