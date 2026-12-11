import { validate, type Schedule } from './schedule.ts';

export type JobDef = Omit<Schedule, 'id'>;

/** `extensions.schedules.settings`: retentionSweep turns on daily idle cleanup; jobs declares static schedules synced on boot. */
export type SchedulesSettings = {
  retentionSweep?: boolean;
  jobs?: Record<string, JobDef>;
};

const KNOWN = new Set(['retentionSweep', 'jobs']);
const JOB_FIELDS = new Set(['agent', 'workflow', 'cron', 'tz', 'times', 'sessionKey', 'input', 'deadline']);

function jobProblems(id: string, raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [`jobs.${id} must be an object`];
  const unknown = Object.keys(raw).filter((k) => !JOB_FIELDS.has(k));
  if (unknown.length) return [`jobs.${id}: unknown field ${unknown.join(', ')}`];
  try {
    validate({ ...(raw as JobDef), id });
    return [];
  } catch (err) {
    return [`jobs.${id}: ${(err as Error).message}`];
  }
}

export const settingsProblems = (settings: unknown): string[] => {
  if (settings === undefined || settings === null) return [];
  if (typeof settings !== 'object' || Array.isArray(settings)) return ['schedules settings must be an object'];
  const s = settings as Record<string, unknown>;
  const problems = Object.keys(s).filter((k) => !KNOWN.has(k)).map((k) => `${k} is not a schedules setting`);
  if (s.retentionSweep !== undefined && typeof s.retentionSweep !== 'boolean') problems.push('retentionSweep must be true or false');
  if (s.jobs !== undefined) {
    if (typeof s.jobs !== 'object' || s.jobs === null || Array.isArray(s.jobs)) problems.push('jobs must be an object');
    else for (const [id, def] of Object.entries(s.jobs as Record<string, unknown>)) problems.push(...jobProblems(id, def));
  }
  return problems;
};
