/** Default periodic sync interval for discovering new or changed reMarkable notebooks (5 minutes). */
export const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;

/** `extensions.remarkable.settings`: `pollIntervalMs` controls periodic rmfakecloud sync (`0` disables polling; default 5 minutes). */
export type RemarkableSettings = { pollIntervalMs?: number };

const KNOWN = new Set(['pollIntervalMs']);

/** Validates `extensions.remarkable.settings`, returning every problem in one pass. */
export const settingsProblems = (raw: unknown): string[] => {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['remarkable settings must be an object'];
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k)).map((k) => `${k} is not a remarkable setting`);
  const poll = o.pollIntervalMs;
  const badPoll = poll !== undefined && (typeof poll !== 'number' || !Number.isInteger(poll) || (poll !== 0 && poll < 10_000));
  return [...unknown, ...(badPoll ? ['pollIntervalMs must be 0 or an integer >= 10000'] : [])];
};
