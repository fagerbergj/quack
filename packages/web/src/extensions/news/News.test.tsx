import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewsCard } from './NewsCard.tsx';
import { NewsPage } from './NewsPage.tsx';
import { SourcesTab } from './SourcesTab.tsx';
import type { Source } from './api.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_REPORT = {
  id: 'rep_1',
  version: 2,
  runId: 'run_1',
  title: 'Daily Digest',
  summary: 'Engine 2.4.1 shipped on Codeberg and Docker Hub.',
  highlights: ['Engine 2.4.1'],
  generatedAt: '2026-12-24T07:02:00Z',
  publishedAt: '2026-12-24T07:02:00Z',
  artifactId: 'news.report:rep_1',
  artifactVersion: 2,
  keptCount: 1,
  filteredCount: 1,
  sourcesChecked: 2,
  unreadCount: 1,
  itemIds: ['itm_1'],
};

const SAMPLE_ITEM = {
  id: 'itm_1',
  disposition: 'curated',
  state: 'unread',
  saved: false,
  categoryId: 'releases',
  title: 'Engine 2.4.1 — faster runtime',
  summary: 'Changelog summary.',
  whyItMatters: 'Merged from Codeberg and Docker Hub.',
  skipRationale: null,
  url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1',
  canonicalUrl: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1',
  sourceId: 'src_1',
  sourceKind: 'git_releases',
  sourceName: 'Engine releases',
  author: 'acme',
  version: 'v2.4.1',
  mergedFrom: [
    { sourceId: 'src_1', sourceItemId: '1', url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1', sourceName: 'Codeberg', sourceKind: 'git_releases' },
    { sourceId: 'src_2', sourceItemId: '2', url: 'https://hub.docker.com/r/acme/engine/tags', sourceName: 'Docker Hub', sourceKind: 'docker_tags' },
  ],
  relevanceScore: 0.9,
  reportId: 'rep_1',
  runId: 'run_1',
  publishedAt: '2026-12-24T07:00:00Z',
  discoveredAt: '2026-12-24T07:01:00Z',
  feedback: 'none',
  createdAt: '2026-12-24T07:01:00Z',
  updatedAt: '2026-12-24T07:01:00Z',
};

const SAMPLE_FILTERED = {
  ...SAMPLE_ITEM,
  id: 'itm_f1',
  disposition: 'filtered',
  title: 'Sponsored roundup #9',
  whyItMatters: null,
  skipRationale: 'Matches your exclusion for sponsored roundups.',
  mergedFrom: [],
};

const parseBody = <T,>(init?: RequestInit): T =>
  JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as T;

function mockNewsFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (url.includes('apps/news/v1/summary')) {
      return new Response(JSON.stringify({
        unreadCount: 1, savedCount: 0, filteredCount: 1, activeSourceCount: 1, pausedSourceCount: 0, sourceErrorCount: 0,
        lastRunId: 'run_1', lastRunStatus: 'completed', lastReportId: 'rep_1', lastReportGeneratedAt: '2026-12-24T07:02:00Z',
        generatedAt: '2026-12-24T07:05:00Z', automationId: 'news-daily', automationLabel: 'Daily at 7:00 AM', nextScheduledRunAt: '2026-12-25T07:00:00Z',
      }), { status: 200 });
    }
    if (url.includes('apps/news/v1/sources/test') && method === 'POST') {
      return new Response(JSON.stringify({ sourceId: null, valid: true, checkedAt: '2026-12-24T07:06:00Z', latencyMs: 42, itemCount: 5, latestItemAt: null, message: 'Reachable — 5 sample items found.', error: null }), { status: 200 });
    }
    if (url.includes('apps/news/v1/sources/src_1') && method === 'PATCH') {
      const body = parseBody<{ name?: string; config?: Record<string, unknown> }>(init);
      return new Response(JSON.stringify({
        id: 'src_1', kind: 'git_releases', name: body.name ?? 'Engine releases', description: null, status: 'active',
        config: body.config ?? {}, pollIntervalMinutes: 60,
        createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-24T07:10:00Z', lastPolledAt: '2026-12-24T07:00:00Z', lastSuccessfulPollAt: '2026-12-24T07:00:00Z',
        sync: { status: 'ok', lastAttemptAt: '2026-12-24T07:00:00Z', lastSuccessfulAt: '2026-12-24T07:00:00Z', consecutiveFailures: 0, lastError: null },
        itemCount: 12,
      }), { status: 200 });
    }
    if (url.includes('apps/news/v1/sources') && method === 'POST') {
      const body = parseBody<{ kind: string; name: string; config: Record<string, unknown> }>(init);
      return new Response(JSON.stringify({
        id: 'src_new', kind: body.kind, name: body.name, description: null, status: 'active', config: body.config,
        pollIntervalMinutes: 60, createdAt: '2026-12-24T07:06:00Z', updatedAt: '2026-12-24T07:06:00Z',
        lastPolledAt: null, lastSuccessfulPollAt: null,
        sync: { status: 'never_polled', lastAttemptAt: null, lastSuccessfulAt: null, consecutiveFailures: 0, lastError: null },
        itemCount: 0,
      }), { status: 201 });
    }
    if (url.includes('apps/news/v1/sources')) {
      return new Response(JSON.stringify({
        items: [{
          id: 'src_1', kind: 'git_releases', name: 'Engine releases', description: null, status: 'active',
          config: { provider: 'codeberg', owner: 'acme', repo: 'engine', includeReleases: true, includeTags: true, includePrereleases: true, limit: 50 }, pollIntervalMinutes: 60,
          createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-24T07:00:00Z', lastPolledAt: '2026-12-24T07:00:00Z', lastSuccessfulPollAt: '2026-12-24T07:00:00Z',
          sync: { status: 'ok', lastAttemptAt: '2026-12-24T07:00:00Z', lastSuccessfulAt: '2026-12-24T07:00:00Z', consecutiveFailures: 0, lastError: null },
          itemCount: 12,
        }],
        nextCursor: null, limit: 100,
      }), { status: 200 });
    }
    if (url.includes('apps/news/v1/interest-profile')) {
      if (method === 'PUT') {
        const body = parseBody<Record<string, unknown>>(init);
        return new Response(JSON.stringify({ id: 'prof_1', ...body, updatedAt: '2026-12-24T07:10:00Z' }), { status: 200 });
      }
      return new Response(JSON.stringify({
        id: 'prof_1',
        interests: ['Prefer releases with changelogs'],
        exclusions: ['Sponsored roundups'],
        categories: [{ id: 'releases', name: 'Releases', guidance: 'Engine updates', enabled: true }],
        updatedAt: '2026-12-24T00:00:00Z',
      }), { status: 200 });
    }
    if (url.includes('apps/news/v1/runs') && method === 'POST') {
      return new Response(JSON.stringify({
        id: 'run_2', status: 'running', triggeredBy: 'manual', automationId: null, sourceIds: ['src_1'],
        sourcesChecked: 0, discoveredCount: 0, newCandidateCount: 0, keptCount: 0, filteredCount: 0,
        reportId: null, startedAt: '2026-12-24T07:10:00Z', completedAt: null, createdAt: '2026-12-24T07:10:00Z',
        error: null, phase: 'polling', sourceErrors: [],
      }), { status: 202 });
    }
    if (url.includes('apps/news/v1/runs')) {
      return new Response(JSON.stringify({
        items: [{
          id: 'run_1', status: 'completed', triggeredBy: 'automations', automationId: 'news-daily', sourceIds: ['src_1'],
          sourcesChecked: 2, discoveredCount: 10, newCandidateCount: 2, keptCount: 1, filteredCount: 1,
          reportId: 'rep_1', startedAt: '2026-12-24T07:00:00Z', completedAt: '2026-12-24T07:02:00Z', createdAt: '2026-12-24T07:00:00Z',
          error: null, phase: null, sourceErrors: [],
        }],
        nextCursor: null, limit: 25,
      }), { status: 200 });
    }
    if (url.includes('apps/news/v1/reports')) {
      return new Response(JSON.stringify({ items: [SAMPLE_REPORT], nextCursor: null, limit: 25 }), { status: 200 });
    }
    if (url.includes('apps/news/v1/filtered-items')) {
      return new Response(JSON.stringify({ items: [SAMPLE_FILTERED], nextCursor: null, limit: 100 }), { status: 200 });
    }
    if (url.includes('apps/news/v1/items/itm_f1/restore') && method === 'POST') {
      return new Response(JSON.stringify({ ...SAMPLE_FILTERED, disposition: 'curated', state: 'unread', whyItMatters: 'Restored manually.', skipRationale: null }), { status: 200 });
    }
    if (url.includes('apps/news/v1/items/itm_1') && method === 'PATCH') {
      const body = parseBody<Record<string, unknown>>(init);
      return new Response(JSON.stringify({ ...SAMPLE_ITEM, ...body }), { status: 200 });
    }
    if (url.includes('apps/news/v1/items')) {
      return new Response(JSON.stringify({ items: [SAMPLE_ITEM], nextCursor: null, limit: 100 }), { status: 200 });
    }
    if (url.includes('apps/news/v1/mutes')) {
      return new Response(JSON.stringify({ items: [], nextCursor: null, limit: 100 }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
}

describe('NewsCard', () => {
  it('renders digest summary, items, and link to #/news', () => {
    render(
      <NewsCard
        a={{ kind: 'news.report', version: 2, hash: 'h1', sealedAt: 1 }}
        report={{
          version: 2, title: 'Daily Digest',
          summary: 'One release worth reading.',
          keptCount: 1, filteredCount: 3, sourcesChecked: 4,
          items: [{ id: 'itm_1', title: 'Engine 2.4.1', url: 'https://example.com/1', whyItMatters: 'Faster builds.' }],
        }}
      />,
    );
    expect(screen.getByText('Daily Digest')).toBeInTheDocument();
    expect(screen.getByText('Engine 2.4.1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open in News Report/i })).toHaveAttribute('href', '#/news');
  });
});

describe('NewsPage', () => {
  it('renders feed with merged badge, restores filtered item, tests & adds a source, updates interests, and links Automations in Runs', async () => {
    const fetchSpy = mockNewsFetch();
    render(<NewsPage />);

    await waitFor(() => expect(screen.getByText('Engine 2.4.1 — faster runtime')).toBeInTheDocument());
    expect(screen.getByText('2 sources merged')).toBeInTheDocument();

    // Expand filtered out section and restore item.
    fireEvent.click(screen.getByRole('button', { name: /Filtered out/i }));
    expect(screen.getByText('Sponsored roundup #9')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore Sponsored roundup #9' }));
    await waitFor(() => expect(screen.getByText(/Restored “Sponsored roundup #9”/)).toBeInTheDocument());

    // Switch to Sources tab, edit existing source via ActionMenu and verify unexposed fields (includePrereleases, limit, both) are preserved.
    fireEvent.click(screen.getByRole('tab', { name: /Sources/i }));
    expect(await screen.findByText('Engine releases')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Engine releases' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Engine releases renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByText('Engine releases renamed')).toBeInTheDocument());
    const patchCall = fetchSpy.mock.calls.find(([u, i]) => typeof u === 'string' && u.includes('apps/news/v1/sources/src_1') && i?.method === 'PATCH');
    const patchBody = parseBody<{ config: Record<string, unknown> }>(patchCall?.[1]);
    expect(patchBody.config).toMatchObject({ provider: 'codeberg', owner: 'acme', repo: 'engine', includeReleases: true, includeTags: true, includePrereleases: true, limit: 50 });

    // Open Add source modal, test draft, and save.
    fireEvent.click(screen.getByRole('button', { name: /Add source/i }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Tech Blog' } });
    fireEvent.change(screen.getByLabelText('Feed URL'), { target: { value: 'https://example.com/feed.xml' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    await waitFor(() => expect(screen.getByText('Reachable — 5 sample items found.')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Save source' }));
    await waitFor(() => expect(screen.getByText('Tech Blog')).toBeInTheDocument());

    // Switch to Interests tab and add an exclusion.
    fireEvent.click(screen.getByRole('tab', { name: 'Interests' }));
    expect(await screen.findByText('Prefer releases with changelogs')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('New exclusion'), { target: { value: 'Crypto hype' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[1]!);
    await waitFor(() => expect(screen.getByText('Crypto hype')).toBeInTheDocument());

    // Switch to Runs tab and verify Automations link + open run report.
    fireEvent.click(screen.getByRole('tab', { name: 'Runs' }));
    expect(await screen.findByRole('link', { name: /Manage in Automations/i })).toHaveAttribute('href', '#/automations');
  });
});

describe('SourcesTab', () => {
  const mkSource = (overrides: Partial<Source> & Pick<Source, 'id' | 'name'>): Source => ({
    kind: 'rss',
    config: { url: 'https://example.com/feed.xml' },
    status: 'active',
    sync: { status: 'ok', lastError: null },
    itemCount: 3,
    lastPolledAt: '2026-04-12T06:00:00Z',
    ...overrides,
  });

  it('shows Paused filter when paused sources exist without errors and supports search filtering', () => {
    const noop = () => undefined;
    const sources = [
      mkSource({ id: 's1', name: 'Active Blog', config: { url: 'https://blog.example.com/rss' } }),
      mkSource({ id: 's2', name: 'Paused Releases', status: 'paused', config: { url: 'https://paused.example.com/rss' } }),
    ];
    render(
      <SourcesTab
        sources={sources}
        pollingId={null}
        onPoll={noop}
        onTogglePause={noop}
        onSaveSource={async () => undefined}
        onDeleteSource={noop}
      />,
    );

    const pausedBtn = screen.getByRole('button', { name: 'Paused (1)' });
    fireEvent.click(pausedBtn);
    expect(screen.getByText('Paused Releases')).toBeInTheDocument();
    expect(screen.queryByText('Active Blog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByText('Active Blog')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search sources' }), { target: { value: 'blog.example' } });
    expect(screen.getByText('Active Blog')).toBeInTheDocument();
    expect(screen.queryByText('Paused Releases')).not.toBeInTheDocument();
  });
});
