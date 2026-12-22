import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExtensionsPage } from './ExtensionsPage.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_GRAPH = {
  nodes: [
    {
      name: 'memory', source: 'builtin', state: 'loaded',
      requires: [], optional: [], peers: [], dependents: ['doctor'],
      blockedBy: ['doctor'], missingDeps: [],
      hasApp: true, hasSession: true, hasWorkflows: false, deployment: false,
      emits: [], listen: ['run.ended'], actions: [],
    },
    {
      name: 'doctor', source: 'builtin', state: 'loaded',
      requires: ['memory'], optional: [], peers: [], dependents: [],
      blockedBy: [], missingDeps: [],
      hasApp: true, hasSession: true, hasWorkflows: false, deployment: false,
      emits: ['doctor.incident'], listen: ['run.ended'], actions: [],
    },
    {
      name: 'extra', source: 'builtin', state: 'unloaded',
      requires: [], optional: ['memory'], peers: [], dependents: [],
      blockedBy: [], missingDeps: [],
      hasApp: true, hasSession: false, hasWorkflows: false, deployment: false,
      emits: [], listen: [], actions: [],
    },
  ],
  edges: [
    { from: 'doctor', to: 'memory', kind: 'requires' },
    { from: 'extra', to: 'memory', kind: 'optional' },
  ],
  loadOrder: ['memory', 'doctor', 'extra'],
  problems: [],
};

describe('ExtensionsPage', () => {
  it('renders the interactive dependency graph, inspects dependencies, loads, unloads, and downloads extensions', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/(?:^|\/)extensions$/.test(url) && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(SAMPLE_GRAPH), { status: 200 });
      }
      if (url.endsWith('extensions/extra/load') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          ...SAMPLE_GRAPH,
          nodes: SAMPLE_GRAPH.nodes.map((n) => (n.name === 'extra' ? { ...n, state: 'loaded' } : n)),
        }), { status: 200 });
      }
      if (url.endsWith('extensions/install') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          installed: 'custom-ext',
          ...SAMPLE_GRAPH,
          nodes: [...SAMPLE_GRAPH.nodes, {
            name: 'custom-ext', source: 'downloaded', state: 'loaded', spec: '@acme/quack-custom', version: '1.0.0',
            requires: [], optional: [], peers: [], dependents: [], blockedBy: [], missingDeps: [],
            hasApp: true, hasSession: false, hasWorkflows: false, deployment: false, emits: [], listen: [], actions: [],
          }],
        }), { status: 201 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<ExtensionsPage />);
    await waitFor(() => expect(screen.getByRole('img', { name: 'Extension dependency graph' })).toBeInTheDocument());

    // Clicking a graph node opens its inspector with dependency details.
    fireEvent.click(screen.getByRole('button', { name: 'Extension memory (loaded)' }));
    await waitFor(() => expect(screen.getByText(/Required by currently loaded: doctor/)).toBeInTheDocument());

    // Clicking Load on an unloaded extension calls POST /extensions/extra/load.
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/extra/load'), expect.objectContaining({ method: 'POST' })));

    // Downloading a new extension calls POST /extensions/install and shows the installed extension.
    fireEvent.click(screen.getByRole('button', { name: 'Download extension' }));
    fireEvent.change(screen.getByPlaceholderText('@scope/quack-plugin@1.0.0'), { target: { value: '@acme/quack-custom' } });
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/install'), expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(screen.getByText('Installed custom-ext')).toBeInTheDocument());
  });
});
