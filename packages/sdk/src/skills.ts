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
  let description = '';
  const tools: string[] = [];
  let inToolsList = false;
  for (const line of block.split(/\r?\n/)) {
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (inToolsList && item) {
      const val = unquote(item[1]!);
      if (val) tools.push(val);
      continue;
    }
    inToolsList = false;
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, val] = kv;
    if (key === 'name') name = unquote(val!);
    else if (key === 'description') description = unquote(val!);
    else if (key === 'tools') {
      if (val!.trim()) tools.push(...parseToolsValue(val!));
      else inToolsList = true;
    }
  }
  return { name, description, tools };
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
      const deferred = new Set((await api.agent(ctx)).deferred.map((t) => t.name));
      const addTools = skill.tools.filter((t) => deferred.has(t));
      const note = addTools.length ? `\n\nActivated deferred tools for your next call: ${addTools.join(', ')}.` : '';
      return {
        output: [{ type: 'text', text: `${skill.body}${note}` }],
        details: { name: skill.name, hash: skill.hash, activated: addTools },
        ...(addTools.length ? { control: { addTools } } : {}),
      };
    },
  }) as ToolRegistration;
}

/** Session extension exposing a compact skill index in the system prompt and the `load_skill` tool. */
export function skillsExtension(skills: SkillDef[]): Extension {
  const index = renderSkillIndex(skills);
  return defineExtension({
    name: 'quack.skills',
    tools: [createLoadSkillTool(skills)],
    ...(index ? { sections: [section('skills', () => index, { tag: false })] } : {}),
  });
}
