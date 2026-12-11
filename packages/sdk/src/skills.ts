import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineExtension, defineTool, section, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';

/** A parsed progressive-disclosure skill loaded from `skills/<name>/SKILL.md`. */
export type SkillDef = {
  name: string;
  description: string;
  tools: string[];
  body: string;
  hash: string;
  source: string;
};

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2').trim();

function parseToolsValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return [];
  return trimmed.slice(1, -1).split(',').map(unquote).filter(Boolean);
}

function parseFrontmatter(block: string): { name: string; description: string; tools: string[] } {
  let name = '';
  const descLines: string[] = [];
  const tools: string[] = [];
  let mode: 'none' | 'tools' | 'description' = 'none';
  for (const line of block.split(/\r?\n/)) {
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (mode === 'tools' && item) {
      const val = unquote(item[1]!);
      if (val) tools.push(val);
      continue;
    }
    if (mode === 'description' && /^\s+\S/.test(line)) {
      descLines.push(line.trim());
      continue;
    }
    mode = 'none';
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, val] = kv;
    const clean = val!.trim();
    if (key === 'name') name = unquote(clean);
    else if (key === 'description') {
      if (clean && clean !== '>' && clean !== '|') descLines.push(unquote(clean));
      mode = 'description';
    } else if (key === 'tools') {
      if (clean) tools.push(...parseToolsValue(clean));
      else mode = 'tools';
    }
  }
  return { name, description: descLines.join(' ').trim(), tools };
}

/** Parses one SKILL.md document, validating required `name` and `description` frontmatter and hashing its contents. */
export function parseSkillMarkdown(raw: string, source: string): SkillDef {
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) throw new Error(`${source}: missing YAML frontmatter (--- ... ---)`);
  const { name, description, tools } = parseFrontmatter(match[1]!);
  if (!name) throw new Error(`${source}: skill frontmatter requires a non-empty "name"`);
  if (!description) throw new Error(`${source}: skill frontmatter requires a non-empty "description"`);
  const hash = createHash('sha256').update(raw).digest('hex');
  return { name, description, tools, body: match[2]!.trim(), hash, source };
}

/** Loads every `<dir>/<subdir>/SKILL.md` sorted by skill name; returns `[]` if `dir` does not exist. */
export function loadSkillsDir(dir: string): SkillDef[] {
  if (!existsSync(dir)) return [];
  const skills: SkillDef[] = [];
  const seen = new Set<string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(file)) continue;
    const skill = parseSkillMarkdown(readFileSync(file, 'utf8'), file);
    if (seen.has(skill.name)) throw new Error(`${file}: duplicate skill name "${skill.name}"`);
    seen.add(skill.name);
    skills.push(skill);
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function renderSkillIndex(skills: SkillDef[]): string {
  if (!skills.length) return '';
  const lines = skills.map((s) => `- ${s.name}: ${s.description}`);
  return `Available skills (call \`load_skill\` before starting work that matches a skill):\n${lines.join('\n')}`;
}

/** Creates the `load_skill` tool, returning the skill body and loading any of its declared deferred tools via `control.addTools`. */
export function createLoadSkillTool(skills: SkillDef[]): ToolRegistration {
  const byName = new Map(skills.map((s) => [s.name, s]));
  return defineTool({
    name: 'load_skill',
    description: 'Load the full instructions for a named skill and automatically activate any deferred tools it requires.',
    parameters: obj({ name: str({ description: 'Exact skill name from the Available skills index.' }) }, { open: true }),
    replay: 'safe',
    async execute(args, api, ctx) {
      const skill = byName.get(args.name.trim());
      if (!skill) {
        const names = skills.map((s) => s.name).join(', ') || 'none';
        return { output: [{ type: 'text', text: `Unknown skill "${args.name}". Available skills: ${names}.` }], isError: true };
      }
      const agent = await api.agent(ctx);
      const deferred = new Set(agent.deferred.map((t) => t.name));
      const offered = new Set(agent.tools.map((t) => t.name));
      const addTools = skill.tools.filter((t) => deferred.has(t));
      const missing = skill.tools.filter((t) => !deferred.has(t) && !offered.has(t));
      const notes = [
        ...(addTools.length ? [`Activated deferred tools for your next call: ${addTools.join(', ')}.`] : []),
        ...(missing.length ? [`Unavailable tools in this session: ${missing.join(', ')}.`] : []),
      ];
      const suffix = notes.length ? `\n\n${notes.join('\n')}` : '';
      return {
        output: [{ type: 'text', text: `${skill.body}${suffix}` }],
        details: { name: skill.name, hash: skill.hash, activated: addTools, ...(missing.length ? { missing } : {}) },
        ...(addTools.length ? { control: { addTools } } : {}),
      };
    },
  }) as ToolRegistration;
}

/** Scoping options for `skillsExtension`: allowlist (`only`; an empty array allows no skills), denylist (`exclude`), and eagerly injected system-prompt bodies (`preload`; extensions whose tools a preloaded skill uses must be loaded eagerly rather than `deferred: true`). */
export type SkillsExtensionOptions = {
  only?: readonly string[];
  exclude?: readonly string[];
  preload?: readonly string[];
};

function selectSkills(skills: readonly SkillDef[], opts?: SkillsExtensionOptions): { preloaded: SkillDef[]; indexed: SkillDef[] } {
  const only = opts?.only !== undefined ? new Set(opts.only) : undefined;
  const exclude = opts?.exclude?.length ? new Set(opts.exclude) : undefined;
  const preload = opts?.preload?.length ? new Set(opts.preload) : undefined;
  const active = skills.filter((s) => (!only || only.has(s.name)) && !exclude?.has(s.name));
  return {
    preloaded: preload ? active.filter((s) => preload.has(s.name)) : [],
    indexed: preload ? active.filter((s) => !preload.has(s.name)) : active,
  };
}

const skillSectionKey = (name: string) => `skill_${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}`;

/** Session extension exposing preloaded skill sections, a compact skill index, and `load_skill` for remaining skills. */
export function skillsExtension(skills: SkillDef[], opts?: SkillsExtensionOptions): Extension {
  const { preloaded, indexed } = selectSkills(skills, opts);
  const index = renderSkillIndex(indexed);
  const sections = [
    ...preloaded.map((s) => section(skillSectionKey(s.name), () => s.body)),
    ...(index ? [section('skills', () => index)] : []),
  ];
  return defineExtension({
    name: 'quack.skills',
    tools: indexed.length ? [createLoadSkillTool(indexed)] : [],
    ...(sections.length ? { sections } : {}),
  });
}
