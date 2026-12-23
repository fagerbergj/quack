import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadSkillsDir, skillsExtension, type ExtensionManifest, type SkillsExtensionOptions } from '@quack/sdk';

const DEFAULT_SKILLS_DIR = fileURLToPath(new URL('../../../../skills', import.meta.url));
const KEYS = ['only', 'exclude', 'preload'] as const;
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');
const skillsDir = () => {
  const override = process.env.QUACK_SKILLS_DIR?.trim();
  return override && existsSync(override) ? override : DEFAULT_SKILLS_DIR;
};

function parseOptions(config: unknown): SkillsExtensionOptions {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  const raw = config as Record<string, unknown>;
  return {
    ...(isStrList(raw.only) && { only: raw.only }),
    ...(isStrList(raw.exclude) && { exclude: raw.exclude }),
    ...(isStrList(raw.preload) && { preload: raw.preload }),
  };
}

function unknownSkillProblems(raw: Record<string, unknown>): string[] {
  const dir = skillsDir();
  if (!existsSync(dir)) return [];
  const known = new Set(loadSkillsDir(dir).map((s) => s.name));
  const problems: string[] = [];
  for (const k of KEYS) {
    if (!isStrList(raw[k])) continue;
    for (const name of raw[k]) if (!known.has(name)) problems.push(`skills.${k} references unknown skill "${name}"`);
  }
  return problems;
}

function validateConfig(config: unknown): string[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return ['skills config must be an object'];
  const raw = config as Record<string, unknown>;
  const problems = Object.keys(raw).filter((k) => !(KEYS as readonly string[]).includes(k)).map((k) => `skills.${k} is not a skills key`);
  for (const k of KEYS) if (raw[k] !== undefined && !isStrList(raw[k])) problems.push(`skills.${k} must be a list of skill names`);
  return [...problems, ...unknownSkillProblems(raw)];
}

export const manifest: ExtensionManifest = {
  name: 'skills',
  description: 'Loads reusable workspace and user skill instructions on demand',
  trust: 'public',
  env: ['QUACK_SKILLS_DIR'],
  validate: validateConfig,
  session: (config) => [skillsExtension(loadSkillsDir(skillsDir()), parseOptions(config))],
};
