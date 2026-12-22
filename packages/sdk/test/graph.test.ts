import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatGraphMermaid, resolvePluginGraph, transitiveDependents, transitiveRequirements } from '../src/graph.ts';
import type { ExtensionManifest } from '../src/manifest.ts';

const mk = (name: string, extra: Partial<ExtensionManifest> = {}): ExtensionManifest => ({
  name,
  app: () => ({ handle: async () => {} }),
  ...extra,
});

test('resolvePluginGraph computes topological load order, detects missing hard deps and cycles, and formats Mermaid', () => {
  const manifests = [
    mk('judge'),
    mk('memory'),
    mk('doctor', { requires: ['memory'] }),
    mk('github', { optional: ['judge'] }),
    mk('dashboard', { requires: ['doctor'], peers: ['github'] }),
  ];

  const full = resolvePluginGraph(manifests);
  assert.deepEqual(full.problems, []);
  assert.ok(full.loadOrder.indexOf('memory') < full.loadOrder.indexOf('doctor'));
  assert.ok(full.loadOrder.indexOf('doctor') < full.loadOrder.indexOf('dashboard'));
  assert.ok(full.loadOrder.indexOf('judge') < full.loadOrder.indexOf('github'));
  assert.deepEqual(transitiveRequirements(manifests, 'dashboard'), ['memory', 'doctor', 'github']);
  assert.deepEqual(transitiveDependents(manifests, 'memory', new Set(['memory', 'doctor', 'dashboard'])), ['dashboard', 'doctor']);

  // Selecting doctor without memory fails validation.
  const missing = resolvePluginGraph(manifests, ['doctor']);
  assert.ok(missing.problems.some((p) => p.includes('doctor requires memory')));

  // Cycles are reported clearly.
  const cyclic = resolvePluginGraph([mk('a', { requires: ['b'] }), mk('b', { requires: ['a'] })]);
  assert.ok(cyclic.problems.some((p) => p.includes('cycle: a -> b -> a')));

  const mermaid = formatGraphMermaid(full.nodes, full.edges, new Map([['memory', 'loaded']]));
  assert.match(mermaid, /flowchart LR/);
  assert.match(mermaid, /doctor -->\|requires\| memory/);
  assert.match(mermaid, /github -\. optional \.-> judge/);
});

test('optional dependencies do not error when absent or cyclic, and unselected manifests do not taint selected graphs', () => {
  // Absent optional dependency is allowed while its edge remains visible in the graph.
  const missingOpt = resolvePluginGraph([mk('github', { optional: ['judge'] })]);
  assert.deepEqual(missingOpt.problems, []);
  assert.deepEqual(missingOpt.loadOrder, ['github']);
  assert.deepEqual(missingOpt.edges, [{ from: 'github', to: 'judge', kind: 'optional' }]);

  // An optional-only cycle does not report a cycle problem and includes all nodes.
  const optCycle = resolvePluginGraph([mk('a', { optional: ['b'] }), mk('b', { optional: ['a'] })]);
  assert.deepEqual(optCycle.problems, []);
  assert.deepEqual([...optCycle.loadOrder].sort(), ['a', 'b']);

  // Mixed hard + opposing optional edges are symmetric regardless of traversal order: hard edge always wins with no cycle error.
  const hardFirst = resolvePluginGraph([mk('a', { requires: ['b'] }), mk('b', { optional: ['a'] })]);
  assert.deepEqual(hardFirst.problems, []);
  assert.deepEqual(hardFirst.loadOrder, ['b', 'a']);
  const optFirst = resolvePluginGraph([mk('a', { optional: ['b'] }), mk('b', { requires: ['a'] })]);
  assert.deepEqual(optFirst.problems, []);
  assert.deepEqual(optFirst.loadOrder, ['a', 'b']);

  // An unselected extension with a missing hard dependency does not produce problems for a valid selected subset.
  const scoped = resolvePluginGraph(
    [mk('healthy'), mk('unselected', { peers: ['missing-peer'], requires: ['missing-req'] })],
    ['healthy'],
  );
  assert.deepEqual(scoped.problems, []);
  assert.deepEqual(scoped.loadOrder, ['healthy']);
});
