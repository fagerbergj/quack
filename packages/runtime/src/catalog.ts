import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Extension } from '@earendil-works/pi-durable';
import { resolvePluginGraph, type Action, type ContributedWorkflows, type ExtensionManifest } from '@quack/sdk';
import type { Catalog, CatalogEntry, DeploymentExtensions } from '@quack/session';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The one list of extension modules this image carries: `quack.extensions` in the runtime package.json, packages or paths from its root. */
export const extensionList = (): string[] => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).quack.extensions;

export async function loadManifests(list: string[] = extensionList()): Promise<ExtensionManifest[]> {
  return Promise.all(list.map(async (spec) => (await import(spec.startsWith('.') ? pathToFileURL(join(root, spec)).href : spec)).manifest as ExtensionManifest));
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

export const manifests = await loadManifests();
export const { catalog, deploymentExtensions } = buildCatalog(manifests);

/** Whether a session's agent holds the grant to read and start other sessions: any extension with `crossSession: true` grants it. */
export const crossSession = (definition: { extensions?: Record<string, unknown> } | null, list: ExtensionManifest[] = manifests): boolean =>
  list.some((m) => m.crossSession && Object.hasOwn(definition?.extensions ?? {}, m.name));

/** The apps a session's agent declares: an extension it selects by name or by a workflow it binds, one every session gets, and every actionable one for a cross-session agent. */
export function declaredApps(definition: { extensions?: Record<string, unknown> } | null, list: ExtensionManifest[] = manifests): Set<string> {
  const selected = definition?.extensions ?? {};
  const wf = (selected.workflows as { workflow?: unknown } | undefined)?.workflow;
  const workflow = typeof wf === 'string' ? wf : '';
  const allActions = crossSession(definition, list);
  const names = list.filter((m) => m.app && (m.deployment || m.name in selected || Boolean(workflow && m.workflows && Object.hasOwn(m.workflows, workflow)) || (allActions && m.actions?.length))).map((m) => m.name);
  return new Set(names);
}
