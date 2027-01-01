import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test } from 'vitest';
import { App } from './App.tsx';
import { Fail, FakeSocket, fetchMock, routes, sess, snapshot, stubViewport, useHarness } from './test-harness.ts';

useHarness(() => ({ 'GET /sessions': { sessions: [] }, 'GET /agents': { agents: [] }, 'GET /artifacts': { artifacts: [] } }));
beforeEach(() => localStorage.clear());

const patchesFor = (key: string) =>
  fetchMock.mock.calls
    .filter(([u, init]) => String(u) === `sessions/${encodeURIComponent(key)}` && init?.method === 'PATCH')
    .map(([, init]) => JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));

test('SessionView keeps labels out of the main header, edits them in Details, and serializes rapid remove/add/accept without resurrecting removed labels', async () => {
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

  // Main chat view stays uncluttered: no top label strip or auto-labeled provenance banner.
  expect(await screen.findByText('+ home-server/ops')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'quack / prs' })).toBeNull();
  expect(screen.queryByText(/Auto-labeled via/)).toBeNull();

  // Open the Details sheet to view and edit labels.
  await userEvent.click(screen.getByRole('button', { name: 'Details' }));
  const details = await screen.findByRole('dialog', { name: 'Details' });

  // Nested label breadcrumbs link directly to the catalog label filter.
  const quackCrumb = within(details).getByRole('link', { name: 'quack / prs' });
  expect(quackCrumb).toHaveAttribute('href', '#/sessions?label=quack%2Fprs');
  expect(within(details).getByRole('link', { name: 'home-server / prs' })).toHaveAttribute('href', '#/sessions?label=home-server%2Fprs');

  // Remove rule-added label quack/prs -> records dismissedLabels and updates optimistically.
  await userEvent.click(within(details).getByRole('button', { name: '+ label' }));
  const pop = within(details).getByRole('dialog', { name: 'Edit labels' });
  await userEvent.click(within(pop).getByRole('button', { name: 'quack/prs' }));
  expect(within(details).queryByRole('link', { name: 'quack / prs' })).toBeNull();
  await waitFor(() => expect(patchesFor('ui:cross')).toHaveLength(1));
  expect(patchesFor('ui:cross')[0]).toEqual({
    labels: [{ path: 'home-server/prs', source: 'rule', rule: 'github PR tools' }],
    dismissedLabels: ['quack/prs'],
  });

  // Immediately adding a custom label builds on optimistic state and never resurrects quack/prs.
  await userEvent.type(within(pop).getByRole('textbox', { name: 'New label path' }), 'quack/audio');
  await userEvent.click(within(pop).getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(patchesFor('ui:cross')).toHaveLength(2));
  expect(patchesFor('ui:cross')[1]).toEqual({
    labels: [
      { path: 'home-server/prs', source: 'rule', rule: 'github PR tools' },
      { path: 'quack/audio', source: 'user', locked: true },
    ],
  });

  // Close the label popover and Details sheet, then accept the AI suggestion; quack/prs stays removed and quack/audio stays present.
  await userEvent.keyboard('{Escape}');
  await userEvent.click(within(details).getByRole('button', { name: 'Close' }));
  expect(screen.getByText('Voice and ASR work is mentioned in the latest messages.')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
  await waitFor(() => expect(patchesFor('ui:cross')).toHaveLength(3));
  expect(patchesFor('ui:cross')[2]).toEqual({
    labels: [
      { path: 'home-server/prs', source: 'rule', rule: 'github PR tools' },
      { path: 'quack/audio', source: 'user', locked: true },
      { path: 'home-server/ops', source: 'user', locked: true },
    ],
    labelSuggestions: null,
  });
  expect(screen.queryByText('+ home-server/ops')).toBeNull();
});

test('dismissing an AI suggestion records dismissedLabels, and a failed label PATCH rolls back optimistic state', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:s1', {
        title: 'Benchmarks',
        labels: [{ path: 'quack/prs', source: 'user', locked: true }],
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

  // A failed PATCH in Details surfaces an alert and rolls the breadcrumb back to server state.
  routes['PATCH /sessions/ui%3As1'] = new Fail(500, { detail: 'write failed' });
  await userEvent.click(screen.getByRole('button', { name: 'Details' }));
  const details = await screen.findByRole('dialog', { name: 'Details' });
  await userEvent.click(within(details).getByRole('button', { name: '+ label' }));
  const pop = within(details).getByRole('dialog', { name: 'Edit labels' });
  await userEvent.click(within(pop).getByRole('button', { name: 'quack/prs' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('write failed');
  expect(await within(details).findByRole('link', { name: 'quack / prs' })).toBeInTheDocument();
});
