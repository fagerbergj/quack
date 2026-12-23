export type EvalSettings = {
  maxConcurrency?: number;
  defaultRetainDays?: number;
  upstreamUrl?: string;
  upstreamTokenEnv?: string;
  langfuseMirror?: boolean;
  allowHostPaths?: boolean;
  sessionsDir?: string;
  runtimePath?: string;
  embedProvider?: string;
  embedModel?: string;
};

const isPositiveInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const isStr = (v: unknown) => typeof v === 'string';

const CHECKS: Record<string, [ok: (v: unknown) => boolean, message: string]> = {
  maxConcurrency: [isPositiveInt, 'maxConcurrency must be a positive integer'],
  defaultRetainDays: [isPositiveInt, 'defaultRetainDays must be a positive integer'],
  upstreamUrl: [(v) => isStr(v) && URL.canParse(v as string), 'upstreamUrl must be a valid URL'],
  upstreamTokenEnv: [isStr, 'upstreamTokenEnv must be a string'],
  langfuseMirror: [(v) => typeof v === 'boolean', 'langfuseMirror must be a boolean'],
  allowHostPaths: [(v) => typeof v === 'boolean', 'allowHostPaths must be a boolean'],
  sessionsDir: [isStr, 'sessionsDir must be a string'],
  runtimePath: [isStr, 'runtimePath must be a string'],
  embedProvider: [isStr, 'embedProvider must be a string'],
  embedModel: [isStr, 'embedModel must be a string'],
};

/** Validates `extensions.eval.settings` from deployment.json. */
export function settingsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['eval settings must be a JSON object'];
  const out: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const rule = CHECKS[k];
    if (!rule) out.push(`unknown setting ${k}`);
    else if (v !== undefined && !rule[0](v)) out.push(rule[1]);
  }
  return out;
}
