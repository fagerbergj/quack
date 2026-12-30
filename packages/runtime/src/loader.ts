import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Extension } from '@earendil-works/pi-durable';
import { isPlainObject, resolvePluginGraph, type Action, type ContributedWorkflows, type ExtensionManifest } from '@quack/sdk';
import type { Catalog, CatalogEntry, DeploymentExtensions } from '@quack/session';

const root = fileURLToPath(new URL('..', import.meta.url));
const DEPLOYMENT_SPECS = ['capacity', 'traces'] as const;
const LEGACY_JUDGE_HOSTS = ['github', 'research', 'contracts', 'workflows'] as const;
const REMOVED_EXTENSIONS = new Set(['lsp', 'messages', 'schedules']);

/** The one list of extension modules this image carries: `quack.extensions` in the runtime package.json, packages or paths from its root. */
export const extensionList = (): string[] => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).quack.extensions;

const importManifest = async (spec: string): Promise<ExtensionManifest> =>
  (await import(spec.startsWith('.') ? pathToFileURL(join(root, spec)).href : spec)).manifest as ExtensionManifest;

export async function loadManifests(list: string[] = extensionList()): Promise<ExtensionManifest[]> {
  return Promise.all(list.map(importManifest));
}

const specName = (spec: string): string | undefined => {
  const local = /^\.\/src\/extensions\/([^/]+)\.ts$/.exec(spec);
  if (local) return local[1];
  const scoped = /^@quack\/([^/]+)$/.exec(spec);
  return scoped?.[1];
};

const workflowOf = (exts: Record<string, unknown>): string | undefined => {
  const wf = isPlainObject(exts.workflows) ? exts.workflows.workflow : undefined;
  return typeof wf === 'string' && wf ? wf : undefined;
};

const hasLegacyJudge = (exts: Record<string, unknown>): boolean =>
  LEGACY_JUDGE_HOSTS.some((n) => {
    const c = exts[n];
    return isPlainObject(c) && ('maxRevisions' in c || 'decisionModel' in c || 'classifier' in c);
  });

/** Extension names and workflow binding referenced by a session's pinned and current agent definitions. */
export function neededExtensionNames(rawAgent: unknown, current?: unknown): { names: string[]; workflow?: string } {
  const rawExts = isPlainObject(rawAgent) && isPlainObject(rawAgent.extensions) ? rawAgent.extensions : {};
  const curExts = isPlainObject(current) && isPlainObject(current.extensions) ? current.extensions : {};
  const names = new Set<string>([...Object.keys(rawExts), ...Object.keys(curExts)]);
  if (!names.has('judge') && hasLegacyJudge(rawExts)) names.add('judge');
  const workflow = workflowOf(curExts) ?? workflowOf(rawExts);
  return { names: [...names], ...(workflow && { workflow }) };
}

function indexSpecs(list: readonly string[]) {
  const byName = new Map<string, string>();
  const unmapped: string[] = [];
  for (const spec of list) {
    const name = specName(spec);
    if (name) byName.set(name, spec);
    else unmapped.push(spec);
  }
  return { byName, unmapped };
}

function pendingSpecs(wanted: ReadonlySet<string>, byName: ReadonlyMap<string, string>, loaded: ReadonlyMap<string, ExtensionManifest>, extra: string[]): string[] {
  const out = [...extra];
  for (const name of wanted) {
    const spec = byName.get(name);
    if (spec && !loaded.has(spec)) out.push(spec);
  }
  return out;
}

function needsFullFallback(wanted: ReadonlySet<string>, byName: ReadonlyMap<string, string>, loaded: ReadonlyMap<string, ExtensionManifest>, workflow: string | undefined, hasUnmapped: boolean): boolean {
  const manifests = [...loaded.values()];
  if (workflow && !manifests.some((m) => m.workflows && Object.hasOwn(m.workflows, workflow))) return true;
  return hasUnmapped && [...wanted].some((n) => !byName.has(n) && !REMOVED_EXTENSIONS.has(n) && !manifests.some((m) => m.name === n));
}

/** Loads only the extension manifests needed for `selected` (plus deployment extensions and transitive dependencies), falling back to full loading when cross-session actions or unmapped workflows require it. */
export async function loadManifestsFor(
  selected: Iterable<string>,
  opts: { list?: string[]; workflow?: string; importSpec?: (spec: string) => Promise<ExtensionManifest> } = {},
): Promise<ExtensionManifest[]> {
  const list = opts.list ?? extensionList();
  const load = opts.importSpec ?? importManifest;
  const { byName, unmapped } = indexSpecs(list);
  const wanted = new Set<string>([...DEPLOYMENT_SPECS, ...selected]);
  if (opts.workflow?.includes('.')) wanted.add(opts.workflow.slice(0, opts.workflow.indexOf('.')));

  const loaded = new Map<string, ExtensionManifest>();
  const loadMissing = async (specs: string[]) => {
    const fresh = specs.filter((s) => !loaded.has(s));
    const entries = await Promise.all(fresh.map(async (s) => [s, await load(s)] as const));
    for (const [s, m] of entries) loaded.set(s, m);
    return entries.map(([, m]) => m);
  };

  let needAll = false;
  for (let pending = pendingSpecs(wanted, byName, loaded, unmapped); pending.length; pending = pendingSpecs(wanted, byName, loaded, [])) {
    for (const m of await loadMissing(pending)) {
      for (const req of [...(m.requires ?? []), ...(m.peers ?? [])]) wanted.add(req);
      if (m.crossSession) needAll = true;
    }
  }

  if (needAll || needsFullFallback(wanted, byName, loaded, opts.workflow, unmapped.length > 0)) await loadMissing(list);
  return list.flatMap((spec) => {
    const m = loaded.get(spec);
    return m ? [m] : [];
  });
}

/** Dynamically imports a downloaded external extension entry module and returns its exported `manifest`. */
export async function loadExternalManifest(entryPath: string): Promise<unknown> {
  const mod = (await import(`${pathToFileURL(entryPath).href}?t=${Date.now()}`)) as { manifest?: unknown };
  return mod.manifest;
}

const entry = (m: ExtensionManifest, workflows: ContributedWorkflows, actions: Action[]): CatalogEntry => {
  const { env } = m;
  return Object.assign((config: unknown) => m.session!(config, workflows, actions), { validate: m.validate, env: typeof env === 'function' ? (config: unknown) => env(config, workflows, actions) : env, requires: m.requires, optional: m.optional, configSource: m.configSource });
};

/** Entries by the name agent definitions select them with, and the extensions every session gets, from the manifests. */
export function buildCatalog(manifests: ExtensionManifest[]): { catalog: Catalog; deploymentExtensions: DeploymentExtensions } {
  const graph = resolvePluginGraph(manifests);
  if (graph.problems.length) throw new Error(graph.problems[0]!);
  const workflows: ContributedWorkflows = Object.assign({}, ...manifests.map((m) => m.workflows));
  const actions = manifests.flatMap((m) => m.actions ?? []);
  const dup = actions.find((a, i) => actions.findIndex((b) => b.name === a.name) !== i);
  if (dup) throw new Error(`action ${dup.name} is declared by two extensions`);
  const withSession = manifests.filter((m) => m.session);
  const always = withSession.filter((m) => m.deployment).map((m) => Object.assign(() => m.session!(undefined, workflows, actions) as Extension[], { env: m.env as readonly string[] | undefined }));
  return { catalog: Object.fromEntries(withSession.filter((m) => !m.deployment).map((m) => [m.name, entry(m, workflows, actions)])), deploymentExtensions: always };
}
