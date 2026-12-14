import type { SealedArtifact } from '../../api.ts';

export type JobMeta = { label: string; run: string; title?: (week: number) => string };

/** Lightweight Sleeper job metadata used by the main bundle without pulling card UI components. */
export const JOB_META = {
  lineup: { label: 'Lineup', run: 'Checking your lineup' },
  waivers: { label: 'Waivers', run: 'Looking at waivers' },
  'trade-finder': { label: 'Trade finder', run: 'Looking for trades' },
  trends: { label: 'Scout', run: 'Scouting roster & wire' },
  digest: { label: 'Recap', run: 'Writing the recap' },
  retro: { label: 'Retro', run: 'Writing the retro' },
  history: { label: 'League history', title: () => 'League history', run: 'Reading league history' },
} satisfies Record<string, JobMeta>;

type JobId = keyof typeof JOB_META;
const metaOf = (job: string): JobMeta | undefined => (Object.hasOwn(JOB_META, job) ? JOB_META[job as JobId] : undefined);

const KEY = /^sleeper:([^:]+):(\d+):([a-z-]+)(?::|$)/;

/** A Sleeper session key, sleeper:<league>:<week>:<job>[:...]; undefined for any other key or job. */
export function parseKey(key: string): { league: string; week: number; job: JobId } | undefined {
  const m = KEY.exec(key);
  return m && metaOf(m[3]!) ? { league: m[1]!, week: Number(m[2]), job: m[3]! as JobId } : undefined;
}

const preview = (job: string, card?: Record<string, unknown>) => job === 'digest' && card?.past === false;

/** The name a job's result goes by everywhere: its session, its sealed card and the page. */
export function jobTitle(job: string, week: number, card?: Record<string, unknown>): string {
  const j = metaOf(job);
  if (!j) return job;
  return j.title?.(week) ?? `Week ${week} ${(preview(job, card) ? 'Preview' : j.label).toLowerCase()}`;
}

/** The card a sealed sleeper.cards artifact holds, or undefined when it is not JSON of a known kind. */
export function cardOf(a: SealedArtifact): (Record<string, unknown> & { kind: string }) | undefined {
  if (a.kind !== 'sleeper.cards') return undefined;
  try {
    const c = JSON.parse(a.content ?? '') as Record<string, unknown> | null;
    return c && typeof c.kind === 'string' && metaOf(c.kind) ? (c as Record<string, unknown> & { kind: string }) : undefined;
  } catch {
    return undefined;
  }
}
