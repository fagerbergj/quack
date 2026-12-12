import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expandProfiles, resolveWorkflowBundle, type WorkflowBundle } from './manifest.ts';

/** An agent bundle discovered on disk alongside its parsed aliases and expanded isolated profiles. */
export type AgentBundleRecord = {
  name: string;
  dir: string;
  path: string;
  def: Record<string, unknown>;
  aliases: string[];
  profiles: WorkflowBundle[];
};

/** Minimal agent shape accepted by `resolveTargetBundle` and `duplicateTargetProblems`. */
export type TargetAgentLike = {
  name: string;
  aliases?: readonly string[];
  profiles?: readonly WorkflowBundle[];
};

/** Result of resolving a target name across agents, profiles, and contributed workflows. */
export type ResolvedBundleTarget<A extends TargetAgentLike = AgentBundleRecord> =
  | { kind: 'agent'; name: string; bundle: A }
  | { kind: 'profile' | 'workflow'; name: string; bundle: WorkflowBundle };

const stringAliases = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((a): a is string => typeof a === 'string') : [];

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function readOptionalText(path: string | undefined): string {
  if (!path) return '';
  try { return readFileSync(path, 'utf8'); }
  catch { return ''; }
}

/** Expands `profiles` for a bundle directory, reading `def.prompt` only when a profile sets `inheritPrompt: true`. */
export function expandBundleProfiles(dir: string, def: Record<string, unknown>, statusOverride?: 'draft' | 'promoted'): WorkflowBundle[] {
  const raw = def.profiles;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const needsPrompt = Object.values(raw as Record<string, { inheritPrompt?: boolean }>).some((p) => p?.inheritPrompt);
  const basePrompt = readOptionalText(needsPrompt && typeof def.prompt === 'string' ? join(dir, def.prompt) : undefined);
  return expandProfiles(statusOverride ? { ...def, status: statusOverride } : def, basePrompt);
}

/** Loads every parseable `<agentsDir>/<dir>/agent.json`, sorted deterministically by directory name, with expanded profiles. */
export function loadAgentBundles(agentsDir: string, filter?: (def: Record<string, unknown>, path: string) => boolean): AgentBundleRecord[] {
  if (!existsSync(agentsDir)) return [];
  const entries = readdirSync(agentsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort(byName);
  const out: AgentBundleRecord[] = [];
  for (const entry of entries) {
    const dir = join(agentsDir, entry.name);
    const path = join(dir, 'agent.json');
    if (!existsSync(path)) continue;
    let def: Record<string, unknown>;
    try { def = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; }
    catch { continue; }
    if (filter && !filter(def, path)) continue;
    const name = typeof def.name === 'string' ? def.name : entry.name;
    out.push({ name, dir, path, def, aliases: stringAliases(def.aliases), profiles: expandBundleProfiles(dir, def) });
  }
  return out;
}

/** Resolves a target id by single precedence: exact agent name, agent alias, profile name/alias, then workflow name/alias. */
export function resolveTargetBundle<A extends TargetAgentLike>(
  agents: readonly A[],
  workflows: readonly WorkflowBundle[],
  name: string,
): ResolvedBundleTarget<A> | undefined {
  const agent = agents.find((a) => a.name === name) ?? agents.find((a) => a.aliases?.includes(name));
  if (agent) return { kind: 'agent', name: agent.name, bundle: agent };
  const profile = resolveWorkflowBundle(agents.flatMap((a) => a.profiles ?? []), name);
  if (profile) return { kind: 'profile', name: profile.name, bundle: profile };
  const workflow = resolveWorkflowBundle(workflows, name);
  return workflow && { kind: 'workflow', name: workflow.name, bundle: workflow };
}

function claimList(
  owners: Map<string, string>,
  problems: string[],
  kind: 'agent' | 'profile' | 'workflow',
  items: readonly { name: string; aliases?: readonly string[] }[],
) {
  for (const item of items) {
    const owner = `${kind}:${item.name}`;
    for (const id of [item.name, ...(item.aliases ?? [])]) {
      const existing = owners.get(id);
      if (existing) problems.push(`duplicate target "${id}" claimed by both ${existing} and ${owner}`);
      else owners.set(id, owner);
    }
  }
}

/** Reports target or alias collisions across agents, their profiles, and contributed workflows. */
export function duplicateTargetProblems(agents: readonly TargetAgentLike[], workflows: readonly WorkflowBundle[]): string[] {
  const owners = new Map<string, string>();
  const problems: string[] = [];
  claimList(owners, problems, 'agent', agents);
  claimList(owners, problems, 'profile', agents.flatMap((a) => a.profiles ?? []));
  claimList(owners, problems, 'workflow', workflows);
  return problems;
}
