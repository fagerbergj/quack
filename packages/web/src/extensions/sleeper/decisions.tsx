import { useCallback, useState } from 'react';

export type DecisionStatus = 'acted' | 'skipped';

export type DecisionTracker = {
  get(itemKey: string): DecisionStatus | undefined;
  set(itemKey: string, status: DecisionStatus | undefined): void;
};

const STORAGE_PREFIX = 'quack:sleeper:decisions:';

const storageKey = (season: string, week: number) => `${STORAGE_PREFIX}${season}:w${week}`;

function readDecisions(season: string, week: number): Record<string, DecisionStatus> {
  try {
    const raw = window.localStorage.getItem(storageKey(season, week));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, DecisionStatus> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === 'acted' || v === 'skipped') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeDecisions(season: string, week: number, map: Record<string, DecisionStatus>) {
  try {
    const key = storageKey(season, week);
    if (Object.keys(map).length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(map));
  } catch {
    // Ignore disabled storage or quota errors.
  }
}

/** Client-side per-(season, week, itemKey) acted/skipped decision tracker backed by localStorage. */
export function useWeekDecisions(season: string): (week: number) => DecisionTracker {
  const [cache, setCache] = useState<Record<string, Record<string, DecisionStatus>>>({});
  return useCallback((week: number): DecisionTracker => {
    const bucket = storageKey(season, week);
    return {
      get: (itemKey) => (cache[bucket] ?? readDecisions(season, week))[itemKey],
      set: (itemKey, status) => {
        setCache((prev) => {
          const cur = { ...(prev[bucket] ?? readDecisions(season, week)) };
          if (status === undefined) delete cur[itemKey];
          else cur[itemKey] = status;
          writeDecisions(season, week, cur);
          return { ...prev, [bucket]: cur };
        });
      },
    };
  }, [cache, season]);
}

export const lineupItemKey = (slot: string, playerId: string) => `lineup:${slot}:${playerId}`;
export const waiverItemKey = (player: { id?: string; name: string }) => `waivers:${player.id ?? player.name}`;
export const tradeItemKey = (deal: { partner?: { team: string }; give?: { name: string }; get?: { name: string } }) =>
  `trades:${deal.partner?.team ?? ''}:${deal.give?.name ?? ''}:${deal.get?.name ?? ''}`;

const toggleBtn = 'focus-ring inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-2 py-0.5 text-[11.5px] font-medium transition sm:min-h-6';

/** Quiet secondary toggle for tracking whether a recommendation was acted on or skipped in Sleeper. */
export function DecisionToggle({ itemKey, label, tracker }: { itemKey: string; label: string; tracker?: DecisionTracker }) {
  if (!tracker) return null;
  const status = tracker.get(itemKey);
  const toggleActed = () => tracker.set(itemKey, status === 'acted' ? undefined : 'acted');
  const toggleSkipped = () => tracker.set(itemKey, status === 'skipped' ? undefined : 'skipped');
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1" role="group" aria-label={`Decision for ${label}`}>
      <button
        type="button"
        aria-pressed={status === 'acted'}
        onClick={toggleActed}
        className={`${toggleBtn} ${status === 'acted' ? 'bg-success-bg font-semibold text-success' : 'text-muted hover:bg-soft hover:text-ink'}`}
      >
        {status === 'acted' ? 'Acted ✓' : 'Mark acted'}
      </button>
      <button
        type="button"
        aria-pressed={status === 'skipped'}
        onClick={toggleSkipped}
        className={`${toggleBtn} ${status === 'skipped' ? 'bg-soft font-semibold text-ink-2 line-through' : 'text-muted hover:bg-soft hover:text-ink'}`}
      >
        {status === 'skipped' ? 'Skipped' : 'Skip'}
      </button>
    </div>
  );
}
