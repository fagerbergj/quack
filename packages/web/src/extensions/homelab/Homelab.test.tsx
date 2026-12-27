import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonRes } from '../../test-harness.ts';
import type { HomelabOverview, HomelabStackDetail, HomelabUpdatesPage } from './api.ts';
import { HomelabPage } from './HomelabPage.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_OVERVIEW: HomelabOverview = {
  configured: true,
  komodoUrl: 'http://komodo-core:9120',
  servers: [
    {
      id: 'srv_1',
      name: 'home-server',
      state: 'Ok',
      version: '2.4.0',
      cpuPerc: 23.4,
      memUsedGb: 14.2,
      memTotalGb: 64.0,
      diskUsedGb: 412.5,
      diskTotalGb: 2000.0,
      coreCount: 16,
      loadOne: 1.25,
    },
  ],
  stacks: [
    {
      id: 'stk_media',
      name: 'media',
      serverId: 'srv_1',
      serverName: 'home-server',
      state: 'running',
      status: 'running(2)',
      services: [
        { service: 'plex', image: 'lscr.io/linuxserver/plex:latest', updateAvailable: true },
        { service: 'sonarr', image: 'lscr.io/linuxserver/sonarr:latest', updateAvailable: false },
      ],
      updatesAvailable: 1,
      autoUpdate: true,
      pollForUpdates: true,
    },
    {
      id: 'stk_caddy',
      name: 'caddy',
      serverId: 'srv_1',
      serverName: 'home-server',
      state: 'running',
      services: [
        { service: 'caddy', image: 'caddy:2.8-alpine', updateAvailable: false },
      ],
      updatesAvailable: 0,
      autoUpdate: false,
      pollForUpdates: true,
    },
  ],
  containers: [
    {
      id: 'ctr_plex',
      name: 'plex',
      serverId: 'srv_1',
      serverName: 'home-server',
      image: 'lscr.io/linuxserver/plex:latest',
      state: 'running',
      status: 'Up 3 days (healthy)',
      health: 'healthy',
      composeProject: 'media',
      cpuPerc: 4.2,
      memUsage: '1.4GiB / 64GiB',
    },
    {
      id: 'ctr_caddy',
      name: 'caddy',
      serverId: 'srv_1',
      serverName: 'home-server',
      image: 'caddy:2.8-alpine',
      state: 'exited',
      status: 'Exited (0) 2 hours ago',
      composeProject: 'caddy',
    },
  ],
  counts: {
    stacksTotal: 2,
    stacksRunning: 2,
    stacksUnhealthy: 0,
    updatesAvailable: 1,
    containersTotal: 2,
    containersRunning: 1,
    containersUnhealthy: 0,
  },
};

const SAMPLE_DETAIL: HomelabStackDetail = {
  ...SAMPLE_OVERVIEW.stacks[0]!,
  description: 'Media streaming stack',
  projectName: 'media',
  fileContents: 'services:\n  plex:\n    image: lscr.io/linuxserver/plex:latest\n',
  environmentKeys: ['PLEX_CLAIM', 'TZ'],
  autoUpdate: true,
  pollForUpdates: true,
  autoUpdateSkipServices: [],
  ignoreServices: [],
};

const SAMPLE_UPDATES: HomelabUpdatesPage = {
  updates: [
    {
      id: 'upd_1',
      operation: 'DeployStack',
      targetType: 'Stack',
      targetId: 'stk_media',
      status: 'Complete',
      success: true,
      username: 'jason',
      startTs: Date.now() - 300_000,
      endTs: Date.now() - 290_000,
    },
    {
      id: 'upd_2',
      operation: 'BackupCoreDatabase',
      targetType: 'System',
      targetId: '',
      status: 'Complete',
      success: true,
      username: '000000000000000000000004',
      startTs: Date.now() - 600_000,
    },
  ],
  nextPage: null,
};

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

const jsonBodyOf = (init?: RequestInit): unknown =>
  JSON.parse(typeof init?.body === 'string' ? init.body : '{}');

function stubHomelab(handler: (url: string, method: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
    handler(urlOf(input), init?.method ?? 'GET', init));
}

function mockHomelabApi(overview: HomelabOverview = SAMPLE_OVERVIEW) {
  return stubHomelab((url, method, init) => {
    if (url.endsWith('apps/homelab/overview') && method === 'GET') return jsonRes(overview);
    if (url.endsWith('apps/homelab/stacks/stk_media') && method === 'GET') return jsonRes(SAMPLE_DETAIL);
    if (url.endsWith('apps/homelab/stacks/stk_media') && method === 'PATCH') {
      const body = jsonBodyOf(init) as Partial<HomelabStackDetail>;
      return jsonRes({ ...SAMPLE_DETAIL, ...body });
    }
    if (url.endsWith('apps/homelab/stacks/stk_media/deploy') && method === 'POST') {
      return jsonRes({ ok: true, updateId: 'upd_deploy', operation: 'DeployStack', status: 'Complete', success: true });
    }
    if (url.endsWith('apps/homelab/check-updates') && method === 'POST') {
      return jsonRes({ checked: 2, updatesAvailable: 1, stacks: [{ id: 'stk_media', name: 'media', services: SAMPLE_DETAIL.services }] });
    }
    if (url.includes('apps/homelab/containers/plex/logs') && method === 'GET') {
      return jsonRes({ server: 'home-server', container: 'plex', stdout: 'plex server ready\n', stderr: 'minor warning\n' });
    }
    if (url.endsWith('apps/homelab/containers/plex/restart') && method === 'POST') {
      return jsonRes({ ok: true, updateId: 'upd_restart', operation: 'RestartContainer', status: 'Complete', success: true });
    }
    if (url.includes('apps/homelab/updates') && method === 'GET') return jsonRes(SAMPLE_UPDATES);
    return jsonRes({ detail: `Unhandled ${method} ${url}` }, 404);
  });
}

describe('HomelabPage', () => {
  it('renders a calm unconfigured setup state when Komodo is not connected', async () => {
    mockHomelabApi({ configured: false, message: 'Add KOMODO_URL and API keys in extension settings to connect.' });
    render(<HomelabPage />);
    await waitFor(() => expect(screen.getByText('Komodo not connected')).toBeInTheDocument());
    expect(screen.getByText('Add KOMODO_URL and API keys in extension settings to connect.')).toBeInTheDocument();
  });

  it('shows server meters, stacks with service subtitles, pending updates, and filters stacks', async () => {
    mockHomelabApi();
    render(<HomelabPage />);
    const summary = await screen.findByRole('region', { name: 'Server summary' });

    expect(within(summary).getByText('home-server')).toBeInTheDocument();
    expect(within(summary).getByText('23%')).toBeInTheDocument();
    expect(within(summary).getByText('14.2 / 64.0 GB')).toBeInTheDocument();
    expect(within(summary).getByText('413 / 2000 GB')).toBeInTheDocument();
    expect(screen.getByText('media')).toBeInTheDocument();
    expect(screen.getByText('plex, sonarr')).toBeInTheDocument();
    expect(screen.getByText('caddy')).toBeInTheDocument();
    expect(screen.getAllByText('1 update').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter stacks' }), { target: { value: 'sonarr' } });
    expect(screen.getByText('media')).toBeInTheDocument();
    expect(screen.queryByText('caddy')).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter stacks' }), { target: { value: 'nonexistent' } });
    expect(screen.getByText('No matching stacks')).toBeInTheDocument();
  });

  it('opens stack detail by clicking the row, shows masked environment keys, and saves compose changes', async () => {
    const fetchSpy = mockHomelabApi();
    render(<HomelabPage />);
    await waitFor(() => expect(screen.getByText('media')).toBeInTheDocument());

    const stacksList = screen.getByRole('list', { name: 'Homelab stacks' });
    const mediaRow = within(stacksList).getAllByRole('listitem')[0]!;
    fireEvent.click(within(mediaRow).getAllByRole('button')[0]!);

    const dialog = await screen.findByRole('dialog', { name: 'media' });
    await waitFor(() => expect(within(dialog).getByText('PLEX_CLAIM')).toBeInTheDocument());
    expect(within(dialog).getByText('TZ')).toBeInTheDocument();
    expect(within(dialog).getByText('Values remain masked in Komodo')).toBeInTheDocument();

    const editor = within(dialog).getByLabelText('Compose file');
    fireEvent.change(editor, { target: { value: 'services:\n  plex:\n    image: lscr.io/linuxserver/plex:1.41\n' } });
    const skipInput = within(dialog).getByLabelText('Skip auto-update services');
    fireEvent.change(skipInput, { target: { value: 'gluetun, postgres' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.getByText('Saved media.')).toBeInTheDocument());
    const patchCall = fetchSpy.mock.calls.find(([u, i]) => urlOf(u).endsWith('apps/homelab/stacks/stk_media') && i?.method === 'PATCH');
    expect(patchCall).toBeDefined();
    expect(jsonBodyOf(patchCall?.[1])).toMatchObject({
      fileContents: 'services:\n  plex:\n    image: lscr.io/linuxserver/plex:1.41\n',
      autoUpdate: true,
      pollForUpdates: true,
      autoUpdateSkipServices: ['gluetun', 'postgres'],
    });
  });

  it('deploys a stack via ActionMenu + ConfirmDialog and checks all updates', async () => {
    const fetchSpy = mockHomelabApi();
    render(<HomelabPage />);
    await waitFor(() => expect(screen.getByText('media')).toBeInTheDocument());

    const stacksList = screen.getByRole('list', { name: 'Homelab stacks' });
    const mediaRow = within(stacksList).getAllByRole('listitem')[0]!;
    fireEvent.click(within(mediaRow).getByRole('button', { name: 'Actions for media' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Deploy' }));

    const confirm = await screen.findByRole('dialog', { name: 'Deploy media?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Deploy stack' }));

    await waitFor(() => expect(screen.getByText('Deployed stack media.')).toBeInTheDocument());
    expect(fetchSpy.mock.calls.some(([u, i]) => urlOf(u).endsWith('apps/homelab/stacks/stk_media/deploy') && i?.method === 'POST')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Check updates' }));
    await waitFor(() => expect(screen.getByText('Checked 2 stacks — 1 update available.')).toBeInTheDocument());
    expect(fetchSpy.mock.calls.some(([u, i]) => urlOf(u).endsWith('apps/homelab/check-updates') && i?.method === 'POST')).toBe(true);
  });

  it('switches to Containers tab, filters state, clicks row for logs, and restarts via ActionMenu', async () => {
    const fetchSpy = mockHomelabApi();
    render(<HomelabPage />);
    await waitFor(() => expect(screen.getByText('media')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('tab', { name: /Containers/ }));
    const containersList = await screen.findByRole('list', { name: 'Homelab containers' });
    const plexRow = within(containersList).getAllByRole('listitem')[0]!;
    expect(within(plexRow).getByText('plex')).toBeInTheDocument();
    expect(within(plexRow).getByText('4.2%')).toBeInTheDocument();
    expect(within(plexRow).getByText('1.4GiB')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Stopped' }));
    expect(screen.queryByText('plex')).not.toBeInTheDocument();
    expect(screen.getByText('caddy')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));

    const refreshedPlexRow = within(screen.getByRole('list', { name: 'Homelab containers' })).getAllByRole('listitem')[0]!;
    fireEvent.click(within(refreshedPlexRow).getAllByRole('button')[0]!);
    const logsDialog = await screen.findByRole('dialog', { name: 'Logs: plex' });
    await waitFor(() => expect(within(logsDialog).getByText('plex server ready')).toBeInTheDocument());
    expect(within(logsDialog).getByText('minor warning')).toBeInTheDocument();

    fireEvent.change(within(logsDialog).getByLabelText('Log tail lines'), { target: { value: '250' } });
    await waitFor(() => expect(fetchSpy.mock.calls.some(([u]) => urlOf(u).includes('tail=250'))).toBe(true));
    fireEvent.click(within(logsDialog).getByRole('button', { name: 'Close' }));

    fireEvent.click(within(refreshedPlexRow).getByRole('button', { name: 'Actions for plex' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restart' }));
    const confirm = await screen.findByRole('dialog', { name: 'Restart plex?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Restart container' }));

    await waitFor(() => expect(screen.getByText('Restarted container plex.')).toBeInTheDocument());
    const restartCall = fetchSpy.mock.calls.find(([u, i]) => urlOf(u).endsWith('apps/homelab/containers/plex/restart') && i?.method === 'POST');
    expect(restartCall).toBeDefined();
    expect(jsonBodyOf(restartCall?.[1])).toEqual({ server: 'home-server' });
  });

  it('switches to Activity tab, humanizes operation names, and hides hex user IDs', async () => {
    mockHomelabApi();
    render(<HomelabPage />);
    await waitFor(() => expect(screen.getByText('media')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('tab', { name: /Activity/ }));
    const list = await screen.findByRole('list', { name: 'Komodo activity' });
    expect(within(list).getByText('Deploy Stack')).toBeInTheDocument();
    expect(within(list).getByText('jason')).toBeInTheDocument();
    expect(within(list).getByText('Backup Core Database')).toBeInTheDocument();
    expect(within(list).queryByText('000000000000000000000004')).not.toBeInTheDocument();
  });
});
