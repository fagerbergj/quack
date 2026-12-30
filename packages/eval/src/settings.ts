import type { TraitModality } from './types.ts';

export type TasteConstitutionConfig = {
  guidance?: string;
  preferences?: Array<{
    text: string;
    modalities?: TraitModality[];
    importance?: 'low' | 'medium' | 'high';
  }>;
};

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
  visualRendererUrl?: string;
  visualRendererTokenEnv?: string;
  constitution?: TasteConstitutionConfig;
};

const isPositiveInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const isStr = (v: unknown) => typeof v === 'string';
const isHttpUrl = (v: unknown) => {
  if (!isStr(v) || !URL.canParse(v as string)) return false;
  const proto = new URL(v as string).protocol;
  return proto === 'http:' || proto === 'https:';
};
const VALID_MODALITIES = new Set<string>(['all', 'ui', 'prose', 'code', 'analysis']);
const VALID_IMPORTANCE = new Set<string>(['low', 'medium', 'high']);

function isValidConstitutionPref(p: unknown): boolean {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return false;
  const o = p as Record<string, unknown>;
  if (typeof o.text !== 'string' || !o.text.trim() || o.text.length > 500) return false;
  if (o.modalities !== undefined && (!Array.isArray(o.modalities) || !o.modalities.length || o.modalities.some((m) => typeof m !== 'string' || !VALID_MODALITIES.has(m)))) return false;
  if (o.importance !== undefined && (typeof o.importance !== 'string' || !VALID_IMPORTANCE.has(o.importance))) return false;
  return true;
}

function isValidConstitution(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (o.guidance !== undefined && (typeof o.guidance !== 'string' || o.guidance.length > 4000)) return false;
  if (o.preferences !== undefined && (!Array.isArray(o.preferences) || o.preferences.some((p) => !isValidConstitutionPref(p)))) return false;
  return true;
}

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
  visualRendererUrl: [isHttpUrl, 'visualRendererUrl must be an http(s) URL'],
  visualRendererTokenEnv: [isStr, 'visualRendererTokenEnv must be a string'],
  constitution: [isValidConstitution, 'constitution must have optional guidance string and preferences array'],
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
