import type { ExtensionManifest } from '@quack/sdk';
import { buildCatalog, extensionList, loadExternalManifest, loadManifests, loadManifestsFor, neededExtensionNames } from './loader.ts';

export { buildCatalog, extensionList, loadExternalManifest, loadManifests, loadManifestsFor, neededExtensionNames };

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
