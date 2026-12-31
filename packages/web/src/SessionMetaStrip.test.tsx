import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test } from 'vitest';
import { App } from './App.tsx';
import { FakeSocket, fetchMock, routes, sess, snapshot, stubViewport, useHarness } from './test-harness.ts';

useHarness(() => ({ 'GET /sessions': { sessions: [] }, 'GET /agents': { agents: [] }, 'GET /artifacts': { artifacts: [] } }));
beforeEach(() => localStorage.clear());

const patchesFor = (key: string) =>
  fetchMock.mock.calls
    .filter(([u, init]) => String(u) === `sessions/${encodeURIComponent(key)}` && init?.method === 'PATCH')
    .map(([, init]) => JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));

test('SessionView renders label breadcrumbs, deliverable pills, rule provenance, inline + label popover, and AI suggestion strip', async () => {
  const row = sess('ui:cross', {
    title: 'Cross-repo voice & ASR rollout',
    state: 'running',
    labels: [
      { path: 'quack/prs', source: 'rule', rule: 'github PR tools' },
      { path: 'home-server/prs', source: 'rule', rule: 'github PR tools' },
    ],
    expectedDeliverables: [
      { kind: 'github.pr', ref: 'fagerbergj/quack#2880', url: 'https://github.com/fagerbergj/quack/pull/2880', status: 'merged' },
      { kind: 'github.pr', ref: 'fagerbergj/home-server#412', url: 'javascript:alert(1)', status: 'open' },
    ],
    labelSuggestions: [
      { path: 'home-server/ops', reason: 'Voice and ASR work is mentioned in the latest messages.' },
    ],
  });
  routes['GET /sessions'] = { sessions: [row] };
  routes['PATCH /sessions/ui%3Across'] = { key: 'ui:cross' };

  stubViewport(false);
  location.hash = '#/s/ui%3Across';
  render(<App />);
  FakeSocket.all[0]!.open();
  FakeSocket.all[0]!.frame(snapshot());

  // Nested label breadcrumbs link directly to the catalog label filter.
  const quackCrumb = await screen.findByRole('link', { name: 'quack / prs' });
  expect(quackCrumb).toHaveAttribute('href', '#/sessions?label=quack%2Fprs');
  expect(screen.getByRole('link', { name: 'home-server / prs' })).toHaveAttribute('href', '#/sessions?label=home-server%2Fprs');

  // Deliverable pills: safe http(s) URL renders link, unsafe URL falls back to plain span.
  const mergedLink = screen.getByRole('link', { name: '✓ PR #2880 merged' });
  expect(mergedLink).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/pull/2880');
  expect(screen.getByText('○ PR #412 open')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /PR #412/ })).toBeNull();

  // Rule provenance is surfaced cleanly on its own quiet line.
  expect(screen.getByText('Auto-labeled via github PR tools')).toBeInTheDocument();

  // Inline + label popover: removing a rule-added label records it in dismissedLabels.
  await userEvent.click(screen.getByRole('button', { name: '+ label' }));
  const pop = screen.getByRole('dialog', { name: 'Edit labels' });
  await userEvent.click(within(pop).getByRole('button', { name: 'quack/prs' }));
  await waitFor(() => expect(patchesFor('ui:cross')).toHaveLength(1));
  expect(patchesFor('ui:cross')[0]).toEqual({
    labels: [{ path: 'home-server/prs', source: 'rule', rule: 'github PR tools' }],
    dismissedLabels: ['quack/prs'],
  });

  // Adding a custom label path locks it with source: 'user'.
  await userEvent.type(within(pop).getByRole('textbox', { name: 'New label path' }), 'quack/audio');
  await userEvent.click(within(pop).getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(patchesFor('ui:cross')).toHaveLength(2));
  expect(patchesFor('ui:cross')[1]).toEqual({
    labels: [
      { path: 'quack/prs', source: 'rule', rule: 'github PR tools' },
      { path: 'home-server/prs', source: 'rule', rule: 'github PR tools' },
      { path: 'quack/audio', source: 'user', locked: true },
    ],
  });

  // Close popover, then accept AI suggestion.
  await userEvent.keyboard('{Escape}');
  expect(screen.getByText('+ home-server/ops')).toBeInTheDocument();
  expect(screen.getByText('Voice and ASR work is mentioned in the latest messages.')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
  await waitFor(() => expect(patchesFor('ui:cross')).toHaveLength(3));
  expect(patchesFor('ui:cross')[2]).toEqual({
    labels: [
      { path: 'quack/prs', source: 'rule', rule: 'github PR tools' },
      { path: 'home-server/prs', source: 'rule', rule: 'github PR tools' },
      { path: 'home-server/ops', source: 'user', locked: true },
    ],
    labelSuggestions: null,
  });
});

test('dismissing an AI suggestion records dismissedLabels and clears labelSuggestions', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:s1', {
        title: 'Benchmarks',
        labelSuggestions: [{ path: 'home-server/ops', reason: 'Matches ops work.' }],
      }),
    ],
  };
  routes['PATCH /sessions/ui%3As1'] = { key: 'ui:s1' };

  stubViewport(false);
  location.hash = '#/s/ui%3As1';
  render(<App />);
  FakeSocket.all[0]!.open();
  FakeSocket.all[0]!.frame(snapshot());

  expect(await screen.findByText('+ home-server/ops')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(patchesFor('ui:s1')).toHaveLength(1));
  expect(patchesFor('ui:s1')[0]).toEqual({
    labelSuggestions: null,
    dismissedLabels: ['home-server/ops'],
  });
});
