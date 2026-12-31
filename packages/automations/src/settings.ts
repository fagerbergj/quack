import { AUTOMATION_FIELDS, validate, type Automation } from './automation.ts';

export type JobDef = Omit<Automation, 'id'>;

/** `extensions.automations.settings`: retentionSweep turns on daily idle cleanup; autoArchive turns on hourly auto-archive sweep; aiTriage opts in to model label suggestions (default false); jobs declares static time or event triggers synced on boot. */
export type AutomationsSettings = {
  retentionSweep?: boolean;
  autoArchive?: boolean;
  aiTriage?: boolean;
  jobs?: Record<string, JobDef>;
};

const KNOWN = new Set(['retentionSweep', 'autoArchive', 'aiTriage', 'jobs']);

function jobProblems(id: string, raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [`jobs.${id} must be an object`];
  const unknown = Object.keys(raw).filter((k) => !AUTOMATION_FIELDS.has(k));
  if (unknown.length) return [`jobs.${id}: unknown field ${unknown.join(', ')}`];
  try {
    validate({ ...(raw as JobDef), id });
    return [];
  } catch (err) {
    return [`jobs.${id}: ${(err as Error).message}`];
  }
}

const BOOL_SETTINGS = ['retentionSweep', 'autoArchive', 'aiTriage'] as const;

export const settingsProblems = (settings: unknown): string[] => {
  if (settings === undefined || settings === null) return [];
  if (typeof settings !== 'object' || Array.isArray(settings)) return ['automations settings must be an object'];
  const s = settings as Record<string, unknown>;
  const problems = Object.keys(s).filter((k) => !KNOWN.has(k)).map((k) => `${k} is not an automations setting`);
  for (const key of BOOL_SETTINGS) {
    if (s[key] !== undefined && typeof s[key] !== 'boolean') problems.push(`${key} must be true or false`);
  }
  if (s.jobs !== undefined) {
    if (typeof s.jobs !== 'object' || s.jobs === null || Array.isArray(s.jobs)) problems.push('jobs must be an object');
    else for (const [id, def] of Object.entries(s.jobs as Record<string, unknown>)) problems.push(...jobProblems(id, def));
  }
  return problems;
};
