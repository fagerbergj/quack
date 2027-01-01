import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonRes } from '../../test-harness.ts';
import type { SentryIssue, SentryIssueDetail, SentryOverview } from './api.ts';
import { SentryPage } from './SentryPage.tsx';

afterEach(() => {
  cleanup();
  localStorage.clear();
  history.replaceState(null, '', '#/');
  vi.restoreAllMocks();
});

const SAMPLE_ISSUES: SentryIssue[] = [
  {
    id: '42',
    shortId: 'QUACK-BACKEND-1A',
    title: 'TypeError: Cannot read properties of undefined',
    culprit: 'packages/distributor/src/apps.ts in appsGateway',
    level: 'error',
    status: 'unresolved',
    count: 17,
    userCount: 3,
    firstSeen: '2026-12-30T10:00:00Z',
    lastSeen: new Date(Date.now() - 120_000).toISOString(),
    permalink: 'http://jason-server:3009/jason/issues/42/',
    project: { id: '1', slug: 'quack-backend', name: 'Quack Backend' },
    repo: 'fagerbergj/quack',
  },
  {
    id: '99',
    shortId: 'QUACK-WEB-9',
    title: 'ChunkLoadError: Loading chunk 4 failed',
    culprit: 'src/App.tsx',
    level: 'warning',
    status: 'resolved',
    count: 5,
    userCount: 1,
    firstSeen: '2026-12-29T10:00:00Z',
    lastSeen: new Date(Date.now() - 3_600_000).toISOString(),
    permalink: 'http://jason-server:3009/jason/issues/99/',
    project: { id: '2', slug: 'quack-web', name: 'Quack Web' },
    repo: 'fagerbergj/quack',
  },
];

const SAMPLE_OVERVIEW: SentryOverview = {
  configured: true,
  org: 'jason',
  publicUrl: 'http://jason-server:3009',
  projects: [
    { id: '1', slug: 'quack-backend', name: 'Quack Backend', platform: 'node', repo: 'fagerbergj/quack' },
    { id: '2', slug: 'quack-web', name: 'Quack Web', platform: 'javascript-react', repo: 'fagerbergj/quack' },
  ],
  counts: { unresolved: 1, projects: 2 },
  projectRepos: { 'quack-backend': 'fagerbergj/quack', 'quack-web': 'fagerbergj/quack' },
  issues: [SAMPLE_ISSUES[0]!],
};

const SAMPLE_DETAIL: SentryIssueDetail = {
  issue: SAMPLE_ISSUES[0]!,
  repo: 'fagerbergj/quack',
  latestEvent: {
    eventId: 'evt-9001',
    dateCreated: '2026-12-31T15:30:00Z',
    exceptionType: 'TypeError',
    exceptionValue: 'Cannot read properties of undefined (reading "id")',
    environment: 'production',
    release: 'quack@1.4.2',
    url: 'http://jason-server:8080/apps/sentry/overview',
    frames: [
      { filename: 'node:internal/http', function: 'emit', lineNo: 120, inApp: false },
      {
        filename: 'packages/distributor/src/apps.ts',
        function: 'appsGateway',
        lineNo: 34,
        colNo: 12,
        inApp: true,
        contextLine: 'const id = app.id;',
      },
    ],
    tags: [
      { key: 'environment', value: 'production' },
      { key: 'runtime', value: 'node 26' },
    ],
    breadcrumbs: [
      { timestamp: new Date(Date.now() - 125_000).toISOString(), category: 'http', level: 'info', message: 'GET /apps/sentry/overview' },
    ],
  },
};

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

const jsonBodyOf = (init?: RequestInit): unknown =>
  JSON.parse(typeof init?.body === 'string' ? init.body : '{}');

function mockSentryApi(overview: SentryOverview = SAMPLE_OVERVIEW) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl = urlOf(input);
    const url = new URL(rawUrl, 'http://localhost');
    const method = init?.method ?? 'GET';
    if (url.pathname.endsWith('/apps/sentry/overview') && method === 'GET') {
      return jsonRes(overview);
    }
    if (url.pathname.endsWith('/apps/sentry/issues') && method === 'GET') {
      const status = url.searchParams.get('status') ?? 'unresolved';
      const project = url.searchParams.get('project') ?? '';
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const filtered = SAMPLE_ISSUES.filter((item) =>
        (status === 'all' || item.status === status)
        && (!project || item.project.slug === project)
        && (!q || item.title.toLowerCase().includes(q) || item.culprit.toLowerCase().includes(q)),
      );
      return jsonRes({ issues: filtered });
    }
    if (url.pathname.endsWith('/apps/sentry/issues/42') && method === 'GET') {
      return jsonRes(SAMPLE_DETAIL);
    }
    if (url.pathname.endsWith('/apps/sentry/issues/42') && method === 'PATCH') {
      const body = jsonBodyOf(init) as { status: string };
      return jsonRes({ ...SAMPLE_ISSUES[0]!, status: body.status });
    }
    if (url.pathname.endsWith('/apps/sentry/issues/42/triage') && method === 'POST') {
      return jsonRes({ sessionKey: 'sentry:quack-backend#42', created: true });
    }
    return jsonRes({ detail: `Unhandled ${method} ${url.pathname}` }, 404);
  });
}

describe('SentryPage', () => {
  it('renders an unconfigured empty state linking to Settings -> Extensions -> Sentry', async () => {
    mockSentryApi({ configured: false, message: 'Set SENTRY_URL, SENTRY_ORG, and SENTRY_API_TOKEN to connect.' });
    render(<SentryPage />);
    expect(await screen.findByText('Sentry not connected')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Configure in Settings/ })).toHaveAttribute('href', '#/settings/extensions');
  });

  it('lists issues and filters by status, project, and search query', async () => {
    const spy = mockSentryApi();
    render(<SentryPage />);

    const list = await screen.findByRole('list', { name: 'Sentry issues' });
    expect(within(list).getByText('QUACK-BACKEND-1A')).toBeInTheDocument();
    expect(within(list).getByText('TypeError: Cannot read properties of undefined')).toBeInTheDocument();
    expect(within(list).getByText('17 events')).toBeInTheDocument();

    // Switch status filter to Resolved -> fetches resolved issues.
    fireEvent.click(screen.getByRole('button', { name: 'Resolved' }));
    await waitFor(() => expect(screen.getByText('QUACK-WEB-9')).toBeInTheDocument());
    expect(screen.queryByText('QUACK-BACKEND-1A')).not.toBeInTheDocument();

    // Switch to All + filter by project + search.
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(screen.getByText('QUACK-BACKEND-1A')).toBeInTheDocument());

    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by project' }), { target: { value: 'quack-web' } });
    await waitFor(() => expect(screen.queryByText('QUACK-BACKEND-1A')).not.toBeInTheDocument());
    expect(screen.getByText('QUACK-WEB-9')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search issues' }), { target: { value: 'nonexistent' } });
    await waitFor(() => expect(screen.getByText('No matching issues')).toBeInTheDocument());
    expect(spy.mock.calls.some(([u]) => urlOf(u).includes('project=quack-web'))).toBe(true);
  });

  it('resolves an issue from the row action menu and opens IssueDetailDialog with stacktrace, tags, breadcrumbs, and Triage with Quack', async () => {
    const spy = mockSentryApi();
    render(<SentryPage />);
    const list = await screen.findByRole('list', { name: 'Sentry issues' });

    // Resolve via row ActionMenu.
    const row = within(list).getAllByRole('listitem')[0]!;
    fireEvent.click(within(row).getByRole('button', { name: 'Actions for QUACK-BACKEND-1A' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resolve' }));
    await waitFor(() => expect(screen.getByText('Marked QUACK-BACKEND-1A as resolved.')).toBeInTheDocument());
    const patchCall = spy.mock.calls.find(([u, i]) => urlOf(u).endsWith('apps/sentry/issues/42') && i?.method === 'PATCH');
    expect(patchCall).toBeDefined();
    expect(jsonBodyOf(patchCall?.[1])).toEqual({ status: 'resolved' });

    // Open IssueDetailDialog by clicking the row.
    const refreshedRow = within(screen.getByRole('list', { name: 'Sentry issues' })).getAllByRole('listitem')[0]!;
    fireEvent.click(within(refreshedRow).getAllByRole('button')[0]!);

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByText('appsGateway')).toBeInTheDocument());
    expect(within(dialog).getByText('in-app')).toBeInTheDocument();
    expect(within(dialog).getByText('const id = app.id;')).toBeInTheDocument();
    expect(within(dialog).getByText('production')).toBeInTheDocument();
    expect(within(dialog).getByText('quack@1.4.2')).toBeInTheDocument();
    expect(within(dialog).getByText('GET /apps/sentry/overview')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Open issue' })).toHaveAttribute('href', 'http://jason-server:3009/jason/issues/42/');

    // Click "Triage with Quack" -> starts triage and navigates to #/s/sentry%3Aquack-backend%2342.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Triage with Quack' }));
    await waitFor(() => expect(location.hash).toBe('#/s/sentry%3Aquack-backend%2342'));
    expect(spy.mock.calls.some(([u, i]) => urlOf(u).endsWith('apps/sentry/issues/42/triage') && i?.method === 'POST')).toBe(true);
  });

  it('shows 100+ unresolved badge when unresolvedHasMore is true and retries failed issue detail loads', async () => {
    let detailAttempts = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(urlOf(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname.endsWith('/apps/sentry/overview') && method === 'GET') {
        return jsonRes({
          ...SAMPLE_OVERVIEW,
          counts: { unresolved: 100, unresolvedHasMore: true, projects: 2 },
        });
      }
      if (url.pathname.endsWith('/apps/sentry/issues/42') && method === 'GET') {
        detailAttempts += 1;
        if (detailAttempts === 1) return jsonRes({ detail: 'GlitchTip temporarily unavailable' }, 502);
        return jsonRes(SAMPLE_DETAIL);
      }
      return jsonRes({ detail: `Unhandled ${method} ${url.pathname}` }, 404);
    });

    render(<SentryPage />);
    expect(await screen.findByText('100+ unresolved')).toBeInTheDocument();

    const list = screen.getByRole('list', { name: 'Sentry issues' });
    fireEvent.click(within(within(list).getAllByRole('listitem')[0]!).getAllByRole('button')[0]!);

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('GlitchTip temporarily unavailable'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(dialog).getByText('appsGateway')).toBeInTheDocument());
    expect(detailAttempts).toBe(2);
  });
});
