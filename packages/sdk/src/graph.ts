import type { ExtensionManifest } from './manifest.ts';

export type EdgeKind = 'requires' | 'optional' | 'peers';

export type PluginGraphEdge = {
  from: string;
  to: string;
  kind: EdgeKind;
};

export type PluginGraphNode = {
  name: string;
  description?: string;
  requires: string[];
  optional: string[];
  peers: string[];
  dependents: string[];
  hasApp: boolean;
  hasSession: boolean;
  hasWorkflows: boolean;
  deployment: boolean;
  trust?: 'public' | 'private';
  emits: string[];
  listen: string[];
  actions: string[];
};

export type PluginGraphResult = {
  nodes: PluginGraphNode[];
  edges: PluginGraphEdge[];
  loadOrder: string[];
  problems: string[];
};

export type ExtensionNodeView = PluginGraphNode & {
  source: 'builtin' | 'downloaded';
  state: 'loaded' | 'unloaded' | 'error';
  spec?: string;
  version?: string;
  error?: string;
  blockedBy: string[];
  missingDeps: string[];
};

export type ExtensionGraphView = {
  nodes: ExtensionNodeView[];
  edges: PluginGraphEdge[];
  loadOrder: string[];
  problems: string[];
};

const dedupe = (list?: readonly string[]): string[] => [...new Set((list ?? []).filter(Boolean))];

function hardDepsOf(m: ExtensionManifest): string[] {
  return dedupe([...(m.requires ?? []), ...(m.peers ?? [])]);
}

function buildNodesAndEdges(manifests: readonly ExtensionManifest[], validateCatalog: boolean) {
  const byName = new Map<string, ExtensionManifest>();
  const problems: string[] = [];
  for (const m of manifests) {
    if (byName.has(m.name)) problems.push(`duplicate extension manifest: ${m.name}`);
    byName.set(m.name, m);
  }
  const dependentsMap = new Map<string, Set<string>>();
  for (const name of byName.keys()) dependentsMap.set(name, new Set());

  const edges: PluginGraphEdge[] = [];
  for (const m of byName.values()) {
    for (const [kind, list] of [['requires', m.requires], ['peers', m.peers], ['optional', m.optional]] as const) {
      for (const dep of dedupe(list)) {
        edges.push({ from: m.name, to: dep, kind });
        if (byName.has(dep)) dependentsMap.get(dep)!.add(m.name);
        else if (validateCatalog && kind !== 'optional') problems.push(`extension ${m.name} names ${kind} dependency "${dep}", which is not installed`);
      }
    }
  }

  const nodes: PluginGraphNode[] = [...byName.values()].map((m) => ({
    name: m.name,
    ...(m.description && { description: m.description }),
    requires: dedupe(m.requires),
    optional: dedupe(m.optional),
    peers: dedupe(m.peers),
    dependents: [...(dependentsMap.get(m.name) ?? [])].sort(),
    hasApp: Boolean(m.app),
    hasSession: Boolean(m.session),
    hasWorkflows: Boolean(m.workflows && Object.keys(m.workflows).length > 0),
    deployment: Boolean(m.deployment),
    trust: m.trust,
    emits: (m.emits ?? []).map((e) => e.type),
    listen: [...(m.listen ?? [])],
    actions: (m.actions ?? []).map((a) => a.name),
  }));

  return { byName, nodes, edges, problems };
}

function hardReachable(start: string, byName: ReadonlyMap<string, ExtensionManifest>, active: ReadonlySet<string>): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop()!;
    const m = byName.get(cur);
    if (!m) continue;
    for (const dep of hardDepsOf(m)) {
      if (active.has(dep) && !seen.has(dep)) {
        seen.add(dep);
        stack.push(dep);
      }
    }
  }
  return seen;
}

function topoSort(names: readonly string[], byName: ReadonlyMap<string, ExtensionManifest>, active: ReadonlySet<string>): { order: string[]; cycles: string[] } {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const order: string[] = [];
  const cycles: string[] = [];
  const reachCache = new Map<string, Set<string>>();
  const reach = (n: string) => {
    let set = reachCache.get(n);
    if (!set) {
      set = hardReachable(n, byName, active);
      reachCache.set(n, set);
    }
    return set;
  };

  const visit = (name: string) => {
    const s = state.get(name);
    if (s === 2) return;
    if (s === 1) {
      const idx = stack.indexOf(name);
      cycles.push(`extension dependency cycle: ${[...stack.slice(idx), name].join(' -> ')}`);
      return;
    }
    const m = byName.get(name);
    if (!m) return;
    state.set(name, 1);
    stack.push(name);
    for (const dep of hardDepsOf(m)) {
      if (active.has(dep)) visit(dep);
    }
    // Optional dependencies softly bias load order only when they cannot conflict with hard dependencies or form a cycle.
    for (const dep of dedupe(m.optional)) {
      if (active.has(dep) && state.get(dep) === undefined && !reach(dep).has(name)) visit(dep);
    }
    stack.pop();
    state.set(name, 2);
    order.push(name);
  };

  for (const name of [...names].sort()) visit(name);
  return { order, cycles };
}

/** Resolves the extension dependency graph, checks missing hard dependencies and cycles, and computes topological load order (dependencies first). */
export function resolvePluginGraph(manifests: readonly ExtensionManifest[], selected?: readonly string[]): PluginGraphResult {
  const { byName, nodes, edges, problems } = buildNodesAndEdges(manifests, !selected);
  const scopeNames = selected ? dedupe(selected) : [...byName.keys()];
  const scopeSet = new Set(scopeNames);

  if (selected) {
    for (const name of scopeNames) {
      const m = byName.get(name);
      if (!m) {
        problems.push(`unknown extension "${name}"`);
        continue;
      }
      for (const dep of hardDepsOf(m)) {
        if (!scopeSet.has(dep)) problems.push(`extension ${name} requires ${dep}, which is not enabled`);
      }
    }
  }

  const { order, cycles } = topoSort(scopeNames, byName, scopeSet);
  return { nodes, edges, loadOrder: order, problems: [...new Set([...problems, ...cycles])] };
}

/** Returns all transitive hard dependencies (`requires` + `peers`) of `name` in topological load order (excluding `name` itself). */
export function transitiveRequirements(manifests: readonly ExtensionManifest[], name: string): string[] {
  const byName = new Map(manifests.map((m) => [m.name, m]));
  const seen = new Set<string>();
  const order: string[] = [];
  const visit = (cur: string) => {
    if (seen.has(cur)) return;
    seen.add(cur);
    const m = byName.get(cur);
    if (!m) return;
    for (const dep of hardDepsOf(m)) visit(dep);
    if (cur !== name) order.push(cur);
  };
  visit(name);
  return order;
}

/** Returns all currently-loaded extensions that transitively depend on `name` via `requires` or `peers`, in safe reverse-unload order (dependents first). */
export function transitiveDependents(manifests: readonly ExtensionManifest[], name: string, loaded: ReadonlySet<string>): string[] {
  const rev = new Map<string, string[]>();
  for (const m of manifests) {
    if (!loaded.has(m.name)) continue;
    for (const dep of hardDepsOf(m)) {
      const list = rev.get(dep) ?? [];
      list.push(m.name);
      rev.set(dep, list);
    }
  }
  const seen = new Set<string>();
  const order: string[] = [];
  const visit = (cur: string) => {
    if (seen.has(cur)) return;
    seen.add(cur);
    for (const child of (rev.get(cur) ?? []).sort()) visit(child);
    if (cur !== name) order.push(cur);
  };
  visit(name);
  return order;
}

/** Renders the extension dependency graph as a Mermaid `flowchart LR` diagram. */
export function formatGraphMermaid(
  nodes: readonly Pick<PluginGraphNode, 'name'>[],
  edges: readonly PluginGraphEdge[],
  states?: ReadonlyMap<string, string>,
): string {
  const safe = (id: string) => id.replace(/[^a-zA-Z0-9_]/g, '_');
  const lines = ['flowchart LR'];
  for (const n of nodes) {
    const st = states?.get(n.name);
    lines.push(`  ${safe(n.name)}["${n.name}${st ? ` (${st})` : ''}"]`);
  }
  for (const e of edges) {
    const arrow = e.kind === 'optional' ? '-. optional .->' : e.kind === 'peers' ? '-->|peers|' : '-->|requires|';
    lines.push(`  ${safe(e.from)} ${arrow} ${safe(e.to)}`);
  }
  return lines.join('\n');
}
