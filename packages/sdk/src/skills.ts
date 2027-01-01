import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import { AgentDoc, defineDoc, defineExtension, defineTool, section, type AgentState, type Conversation, type Extension, type PromptInput, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { badRequest } from './http.ts';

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

/** Durable per-conversation list of skill names activated structurally (ordered, deduplicated). */
export type ActiveSkillsDoc = { names: string[] };

export const ActiveSkills = defineDoc<ActiveSkillsDoc>({
  kind: 'quack.active-skills',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ names: [] }),
  checkpointWhen: () => false,
});

const extensionSkills = new WeakMap<Extension, readonly SkillDef[]>();
const EMPTY_NAMES: ReadonlySet<string> = new Set();

/** Collects all skills exposed by installed `skillsExtension` instances, deduplicated by name in extension order. */
export function skillsOf(extensions: readonly Extension[] | undefined): SkillDef[] {
  const out: SkillDef[] = [];
  const seen = new Set<string>();
  for (const ext of extensions ?? []) {
    for (const skill of extensionSkills.get(ext) ?? []) {
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      out.push(skill);
    }
  }
  return out;
}

function resolveRequestedSkills(skills: readonly SkillDef[], names: readonly string[]): SkillDef[] {
  const requested = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (!requested.length) return [];
  const byName = new Map(skills.map((s) => [s.name, s]));
  const unknown = requested.filter((n) => !byName.has(n));
  if (unknown.length) {
    const avail = skills.map((s) => s.name).join(', ');
    const detail = avail
      ? `unknown skill${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Available skills: ${avail}`
      : `unknown skill${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (no skills are configured in this session)`;
    throw badRequest(detail);
  }
  return requested.map((n) => byName.get(n)!);
}

function mergeModelTools(state: AgentState, toAdd: readonly string[]): string[] {
  const added: string[] = [];
  const mt = state.modelTools;
  if (Array.isArray(mt)) {
    for (const name of toAdd) {
      if (!mt.includes(name)) { mt.push(name); added.push(name); }
    }
    return added;
  }
  const remove = (mt?.remove ?? []).filter((name) => !toAdd.includes(name));
  const add = [...(mt?.add ?? [])];
  for (const name of toAdd) {
    if (!add.includes(name)) { add.push(name); added.push(name); }
  }
  state.modelTools = { ...(remove.length ? { remove } : {}), add };
  return added;
}

/** Validates and durably activates named skills on a conversation, loading their deferred tools while preserving existing `modelTools`. */
export async function activateSkills(
  root: Conversation,
  skills: readonly SkillDef[],
  names: readonly string[],
  ctx: Context,
): Promise<{ activated: string[]; addedTools: string[] }> {
  const resolved = resolveRequestedSkills(skills, names);
  if (!resolved.length) return { activated: [], addedTools: [] };
  const agent = await root.agent(ctx);
  const deferred = new Set(agent.deferred.map((t) => t.name));
  const toAdd = [...new Set(resolved.flatMap((s) => s.tools).filter((t) => deferred.has(t)))];
  return root.commit(async (tx) => {
    const doc = await tx.doc(ActiveSkills, root.id);
    const activated: string[] = [];
    for (const s of resolved) {
      if (doc.names.includes(s.name)) continue;
      doc.names.push(s.name);
      activated.push(s.name);
    }
    const addedTools = toAdd.length ? mergeModelTools(await tx.doc(AgentDoc, root.id), toAdd) : [];
    return { activated, addedTools };
  }, ctx);
}

const skillSectionKey = (name: string) => `skill_${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}`;

/** Session extension exposing preloaded/activated skill sections, a dynamic skill index, and `load_skill` for remaining skills. */
export function skillsExtension(skills: SkillDef[], opts?: SkillsExtensionOptions): Extension {
  const { preloaded, indexed } = selectSkills(skills, opts);
  const activeCache = new WeakMap<PromptInput, Promise<ReadonlySet<string>>>();
  const readActive = (input: PromptInput | undefined, ctx: Context): Promise<ReadonlySet<string>> => {
    if (!input?.read) return Promise.resolve(EMPTY_NAMES);
    let cached = activeCache.get(input);
    if (!cached) {
      cached = input.read.snapshot(ActiveSkills, input.conversationId, ctx).then((doc) => new Set(doc?.names ?? []));
      activeCache.set(input, cached);
    }
    return cached;
  };
  const sections = [
    ...preloaded.map((s) => section(skillSectionKey(s.name), () => s.body)),
    ...indexed.map((s) => section(skillSectionKey(s.name), async (input, ctx) => ((await readActive(input, ctx)).has(s.name) ? s.body : undefined))),
    ...(indexed.length
      ? [section('skills', (input, ctx) => {
        if (!input?.read) return renderSkillIndex(indexed) || undefined;
        return readActive(input, ctx).then((active) => {
          const remaining = indexed.filter((s) => !active.has(s.name));
          return remaining.length ? renderSkillIndex(remaining) : undefined;
        });
      })]
      : []),
  ];
  const ext = defineExtension({
    name: 'quack.skills',
    tools: indexed.length ? [createLoadSkillTool(indexed)] : [],
    ...(sections.length ? { sections } : {}),
  });
  extensionSkills.set(ext, [...preloaded, ...indexed]);
  return ext;
}
