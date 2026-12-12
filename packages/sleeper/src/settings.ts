/** `extensions.sleeper.settings`: the league the service acts on, the owner whose lineup/waiver/trade jobs it schedules, and optional event polling interval. */
export type SleeperSettings = { league: string; owner?: string; pollIntervalMs?: number };

const KNOWN = new Set(['league', 'owner', 'pollIntervalMs']);

export const settingsProblems = (settings: unknown): string[] => {
  const s = (settings ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !KNOWN.has(k)).map((k) => `${k} is not a sleeper setting`);
  const text = (k: string) => (typeof s[k] === 'string' && s[k] ? [] : [`${k} must be a non-empty string`]);
  const poll = s.pollIntervalMs === undefined || (typeof s.pollIntervalMs === 'number' && Number.isInteger(s.pollIntervalMs) && s.pollIntervalMs >= 0)
    ? []
    : ['pollIntervalMs must be a non-negative integer'];
  return [...unknown, ...text('league'), ...(s.owner === undefined ? [] : text('owner')), ...poll];
};
