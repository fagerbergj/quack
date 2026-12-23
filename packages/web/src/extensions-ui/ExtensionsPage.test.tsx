import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
      description: 'Long-term facts and semantic search across past sessions',
      requires: [], optional: [], peers: [], dependents: ['doctor'],
      blockedBy: ['doctor'], missingDeps: [],
      hasApp: true, hasSession: true, hasWorkflows: false, deployment: false,
      emits: [], listen: ['run.ended'], actions: [],
    },
    {
      name: 'doctor', source: 'builtin', state: 'loaded',
      description: 'Scans sessions for tool and connection failures and runs health probes',
      requires: ['memory'], optional: ['judge'], peers: [], dependents: [],
      blockedBy: [], missingDeps: [],
      hasApp: true, hasSession: true, hasWorkflows: false, deployment: false,
      emits: ['doctor.incident'], listen: ['run.ended'], actions: [],
    },
    {
      name: 'judge', source: 'builtin', state: 'loaded',
      description: 'Optional rubric checks that gate reviews, specs, and outputs',
      requires: [], optional: [], peers: [], dependents: ['doctor'],
      blockedBy: [], missingDeps: [],
      hasApp: false, hasSession: true, hasWorkflows: false, deployment: false,
      emits: [], listen: [], actions: [],
    },
    {
      name: 'extra', source: 'builtin', state: 'unloaded',
      description: 'Optional external tool extension',
      requires: [], optional: ['memory'], peers: [], dependents: [],
      blockedBy: [], missingDeps: [],
      hasApp: true, hasSession: false, hasWorkflows: false, deployment: false,
      emits: [], listen: [], actions: [],
    },
  ],
  edges: [
    { from: 'doctor', to: 'memory', kind: 'requires' },
    { from: 'doctor', to: 'judge', kind: 'optional' },
    { from: 'extra', to: 'memory', kind: 'optional' },
  ],
  loadOrder: ['memory', 'judge', 'doctor', 'extra'],
  problems: [],
};

describe('ExtensionsPage', () => {
  it('renders graph lanes, descriptions, funnel search filter, cascade unload confirmation, load, and install', async () => {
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
      if (url.endsWith('extensions/memory/unload') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          ...SAMPLE_GRAPH,
          nodes: SAMPLE_GRAPH.nodes.map((n) => (n.name === 'memory' || n.name === 'doctor' ? { ...n, state: 'unloaded', blockedBy: [] } : n)),
        }), { status: 200 });
      }
      if (url.endsWith('extensions/install') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          installed: 'custom-ext',
          ...SAMPLE_GRAPH,
          nodes: [...SAMPLE_GRAPH.nodes, {
            name: 'custom-ext', source: 'downloaded', state: 'loaded', spec: '@acme/quack-custom', version: '1.0.0',
            description: 'Custom downloaded extension',
            requires: [], optional: [], peers: [], dependents: [], blockedBy: [], missingDeps: [],
            hasApp: true, hasSession: false, hasWorkflows: false, deployment: false, emits: [], listen: [], actions: [],
          }],
        }), { status: 201 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<ExtensionsPage />);
    await waitFor(() => expect(screen.getByRole('img', { name: 'Extension dependency graph' })).toBeInTheDocument());

    // Descriptions appear and "no hard dependencies" boilerplate is gone.
    expect(screen.getByText('Long-term facts and semantic search across past sessions')).toBeInTheDocument();
    expect(screen.queryByText(/no hard dependencies/i)).not.toBeInTheDocument();
    expect(screen.getByText('OPTIONAL ADD-ON')).toBeInTheDocument();

    // Clicking a graph node opens its inspector with dependency details.
    fireEvent.click(screen.getByRole('button', { name: 'Extension memory (loaded)' }));
    await waitFor(() => expect(screen.getByText(/Required by currently loaded: doctor/)).toBeInTheDocument());

    // Clicking Unload on an extension with loaded dependents opens a confirmation dialog (Escape dismissible) before cascading.
    const memoryRow = screen.getByRole('button', { name: 'memory' }).closest('li')!;
    fireEvent.click(within(memoryRow).getByRole('button', { name: 'Unload' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/Unload “memory”\?/);
    expect(dialog).toHaveTextContent(/1 loaded extension requires it: doctor/);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent.click(within(memoryRow).getByRole('button', { name: 'Unload' }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Unload 2 extensions' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/memory/unload'), expect.objectContaining({ method: 'POST' })));

    // Funnel filter icon reveals search input and filters rows by description.
    fireEvent.click(screen.getByRole('button', { name: 'Search extensions' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search extensions' }), { target: { value: 'rubric' } });
    expect(screen.getByRole('button', { name: 'judge' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'extra' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

    // Clicking Load on an unloaded extension calls POST /extensions/extra/load.
    const extraRow = screen.getByRole('button', { name: 'extra' }).closest('li')!;
    fireEvent.click(within(extraRow).getByRole('button', { name: 'Load' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/extra/load'), expect.objectContaining({ method: 'POST' })));

    // Downloading a new extension calls POST /extensions/install and shows the installed extension.
    fireEvent.click(screen.getByRole('button', { name: 'Download extension' }));
    fireEvent.change(screen.getByPlaceholderText('@scope/quack-plugin@1.0.0'), { target: { value: '@acme/quack-custom' } });
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/install'), expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(screen.getByText('Installed custom-ext')).toBeInTheDocument());
  });
});
