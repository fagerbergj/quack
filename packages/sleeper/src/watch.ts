import type { AppContext, EventCatalogEntry } from '@quack/sdk';
import type { Json, SleeperClient } from './ports.ts';
import type { Store } from './store.ts';

/** All domain event hooks emitted by `@quack/sleeper`. */
export const SLEEPER_EMITS: readonly EventCatalogEntry[] = [
  { type: 'sleeper.transaction.created', description: 'New waiver claim, trade, or free-agent move in the Sleeper league', fields: ['leagueId', 'transactionId', 'type', 'status', 'week', 'rosterIds', 'involvesOwner', 'addsCount', 'dropsCount'] },
  { type: 'sleeper.nfl.week_changed', description: 'NFL season or week advanced on Sleeper', fields: ['leagueId', 'season', 'week', 'previousWeek', 'seasonType'] },
  { type: 'sleeper.player.injury_changed', description: 'Daily injury status change for a player on the owner roster (backed by Sleeper 24h players cache)', fields: ['leagueId', 'playerId', 'playerName', 'position', 'team', 'fromStatus', 'toStatus', 'week'] },
];

export type SleeperWatcherDeps = {
  store: Pick<Store, 'getState' | 'setState'>;
  client: Pick<SleeperClient, 'state' | 'users' | 'rosters' | 'players' | 'transactions'>;
  league: string;
  owner?: string;
  emit?: AppContext['emit'];
  now?: () => number;
};

export type SleeperSyncResult = { weekChanged: boolean; transactions: number; injuries: number };

function ownerRosterOf(users: Json[], rosters: Json[], owner: string | undefined): { rosterId?: number; players: string[] } {
  if (!owner) return { players: [] };
  const target = owner.toLowerCase();
  const user = users.find((u) => String(u?.username ?? '').toLowerCase() === target || String(u?.display_name ?? '').toLowerCase() === target);
  if (!user?.user_id) return { players: [] };
  const roster = rosters.find((r) => r?.owner_id === user.user_id);
  const players = Array.isArray(roster?.players) ? roster.players.filter((id: unknown): id is string => typeof id === 'string') : [];
  return { rosterId: typeof roster?.roster_id === 'number' ? roster.roster_id : undefined, players };
}

function parseJsonMap(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function syncWeek(deps: SleeperWatcherDeps, state: Json, seeded: boolean, at: number): boolean {
  const season = String(state?.season ?? '');
  const week = Number(state?.week ?? 0);
  const seasonType = String(state?.season_type ?? '');
  const key = `week:${deps.league}`;
  const prev = deps.store.getState(key);
  const next = `${season}:${seasonType}:${week}`;
  deps.store.setState(key, next);
  if (!seeded || !prev || prev === next) return false;
  const previousWeek = Number(prev.split(':').at(-1) ?? 0);
  deps.emit?.({
    id: `sleeper:week:${deps.league}:${season}:${seasonType}:${week}`,
    type: 'sleeper.nfl.week_changed',
    trust: 'private',
    at,
    data: { leagueId: deps.league, season, week, previousWeek, seasonType },
  });
  return true;
}

const countKeys = (v: unknown) => (v && typeof v === 'object' ? Object.keys(v as Record<string, unknown>).length : 0);

function emitTransaction(deps: SleeperWatcherDeps, tx: Json, txId: string, week: number, ownerRosterId: number | undefined, at: number) {
  const rosterIds = Array.isArray(tx.roster_ids) ? tx.roster_ids.filter((n: unknown): n is number => typeof n === 'number') : [];
  deps.emit?.({
    id: `sleeper:tx:${deps.league}:${txId}`,
    type: 'sleeper.transaction.created',
    trust: 'private',
    at,
    data: {
      leagueId: deps.league, transactionId: txId, type: String(tx.type ?? ''), status: String(tx.status ?? ''),
      week, rosterIds, involvesOwner: ownerRosterId !== undefined && rosterIds.includes(ownerRosterId),
      addsCount: countKeys(tx.adds), dropsCount: countKeys(tx.drops),
    },
  });
}

async function syncTransactions(deps: SleeperWatcherDeps, week: number, ownerRosterId: number | undefined, at: number): Promise<number> {
  if (!deps.client.transactions || week < 1) return 0;
  const txSeedKey = `tx_seeded:${deps.league}`;
  const txSeeded = deps.store.getState(txSeedKey) === '1';
  const txs = ((await deps.client.transactions(deps.league, week)) ?? []) as Json[];
  let emitted = 0;
  for (const tx of txs) {
    const txId = String(tx?.transaction_id ?? '');
    if (!txId) continue;
    const seenKey = `tx:${deps.league}:${txId}`;
    if (deps.store.getState(seenKey) === '1') continue;
    deps.store.setState(seenKey, '1');
    if (!txSeeded) continue;
    emitTransaction(deps, tx, txId, week, ownerRosterId, at);
    emitted++;
  }
  if (!txSeeded) deps.store.setState(txSeedKey, '1');
  return emitted;
}

async function syncInjuries(deps: SleeperWatcherDeps, playerIds: string[], week: number, seeded: boolean, at: number): Promise<number> {
  if (!playerIds.length) return 0;
  const allPlayers = (await deps.client.players()) as Record<string, { full_name?: string; position?: string; team?: string; injury_status?: string | null }>;
  const key = `injuries:${deps.league}`;
  const prev = parseJsonMap(deps.store.getState(key));
  const next: Record<string, string> = {};
  let emitted = 0;
  for (const id of playerIds) {
    const p = allPlayers[id];
    if (!p) continue;
    const status = p.injury_status ? String(p.injury_status) : 'Healthy';
    next[id] = status;
    if (seeded && prev[id] !== undefined && prev[id] !== status) {
      deps.emit?.({
        id: `sleeper:injury:${deps.league}:${id}:${status}:${week}:${at}`,
        type: 'sleeper.player.injury_changed',
        trust: 'private',
        at,
        data: {
          leagueId: deps.league, playerId: id, playerName: p.full_name ?? id,
          position: p.position ?? '', team: p.team ?? '', fromStatus: prev[id], toStatus: status, week,
        },
      });
      emitted++;
    }
  }
  deps.store.setState(key, JSON.stringify(next));
  return emitted;
}

/** Polls Sleeper league state, transactions, and owner roster injuries, emitting deduplicated private domain events. */
export function createSleeperWatcher(deps: SleeperWatcherDeps) {
  const now = deps.now ?? Date.now;
  let inflight: Promise<SleeperSyncResult> | undefined;

  async function runSync(): Promise<SleeperSyncResult> {
    const at = now();
    const seedKey = `seeded:${deps.league}`;
    const seeded = deps.store.getState(seedKey) === '1';
    const [nfl, users, rosters] = await Promise.all([
      deps.client.state(),
      deps.owner ? deps.client.users(deps.league) : Promise.resolve([]),
      deps.owner ? deps.client.rosters(deps.league) : Promise.resolve([]),
    ]);
    const week = Number(nfl?.week ?? 0);
    const { rosterId, players } = ownerRosterOf(users as Json[], rosters as Json[], deps.owner);
    const weekChanged = syncWeek(deps, nfl, seeded, at);
    const transactions = await syncTransactions(deps, week, rosterId, at);
    const injuries = await syncInjuries(deps, players, week, seeded, at);
    if (!seeded) deps.store.setState(seedKey, '1');
    return { weekChanged, transactions, injuries };
  }

  return {
    sync(): Promise<SleeperSyncResult> {
      if (!inflight) inflight = runSync().finally(() => { inflight = undefined; });
      return inflight;
    },
  };
}
