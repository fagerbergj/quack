import type { SleeperScore } from './ports.ts';

// The scores feed was seen spelling it 'cancelled'; the schedule feed has been documented as 'canceled'. Either voids the game.
const VOID = new Set(['cancelled', 'canceled', 'postponed']);

// Out, IR, Doubtful and suspended players do not play this week; Questionable ones may, and the model weighs them.
export const UNAVAILABLE = new Set(['Out', 'IR', 'Doubtful', 'Sus']);

/** A game that will not be played at its listed time, by its schedule `status` or its score `metadata.status`. */
export const voidGame = (status: unknown) => VOID.has(String(status));

/** Kickoff instant (ms) by game id from a week's scores; a flex-scheduled game's start_time is a placeholder, so it has none. */
export function kickoffsByGame(scores: SleeperScore[]): Map<string, number> {
  const real = scores.filter((s) => (s.start_time ?? 0) > 0 && s.game_id && !voidGame(s.metadata?.status) && s.metadata?.status !== 'flex-schedule');
  return new Map(real.map((s) => [s.game_id!, s.start_time!]));
}

/** The week's known kickoff instants. */
export const kickoffTimes = (scores: SleeperScore[]) => [...kickoffsByGame(scores).values()];
