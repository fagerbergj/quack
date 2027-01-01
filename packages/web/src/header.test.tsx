import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import { App } from './App.tsx';
import { FakeSocket, streamsOf, routes, sess, snapshot, stubViewport, useHarness } from './test-harness.ts';

useHarness(() => ({ 'GET /sessions': { sessions: [] }, 'GET /agents': { agents: [] }, 'GET /artifacts': { artifacts: [] } }));

const REVIEW = 'github:fagerbergj/quack#2243';
// Reviews from two repos, so the list prefixes the repo; the header must not.
const SESSIONS = [
  sess(REVIEW, { title: 'fix(judge): Every failing item is named in the verdict', cost: { currencyCode: 'USD', amountMicros: '110000' } }),
  sess('github:acme/tool#5', { title: 'feat: add retries' }),
  sess('research:r1', { agent: 'researcher', title: 'What changed in the Langfuse v4 public ingestion API? Cite sources.' }),
  sess('home:main', { agent: 'quack', title: 'Plan the week' }),
  sess('sleeper:L1:8:lineup', { agent: 'sleeper' }),
  sess('contracts:c1', { agent: 'contracts', title: 'Sleeper schedule endpoint' }),
];

async function header(key: string, sessions = SESSIONS) {
  routes['GET /sessions'] = { sessions };
  routes['GET /apps/github/repos/fagerbergj/quack/pulls/2243'] = { number: 2243, state: 'open', merged: false, merged_at: null, closed_at: null, html_url: 'https://github.com/fagerbergj/quack/pull/2243', title: 't' };
  routes[`GET /sessions/contracts%3Ac1/asks?${new URLSearchParams({ pageSize: '1000', q: 'type:question state:resolved' })}`] = { asks: [] };
  stubViewport(false);
  location.hash = `#/s/${encodeURIComponent(key)}`;
  render(<App />);
  FakeSocket.all[0]!.open();
  FakeSocket.all[0]!.frame(snapshot());
  // The session header's h1 is the one with the status line under it; a studio pane has statuses of its own.
  const statuses = await screen.findAllByRole('status');
  const line2 = statuses.map((s) => s.parentElement!).find((p) => p.previousElementSibling?.tagName === 'H1')!;
  return { line1: line2.previousElementSibling as HTMLElement, line2, bar: line2.parentElement!.parentElement! };
}

test('a review leads with its PR title; its PR badge (state and number), repo and cost sit on line 2', async () => {
  const { line1, line2 } = await header(REVIEW);
  expect(line1).toHaveTextContent(/^#2243 Every failing item is named in the verdict$/);
  expect(within(line1).getByText('#2243'), 'the badge shows the number; line 1 keeps it for screen readers').toHaveClass('sr-only');
  expect(line1).toHaveAttribute('title', 'Every failing item is named in the verdict');
  streamsOf('apps/github/events').at(-1)!.open();
  expect(await within(line2).findByRole('link', { name: 'Pull request #2243, open, on GitHub' })).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/pull/2243');
  expect(line2).toHaveTextContent(/^Idle#2243fagerbergj\/quack\$0\.11$/);
});

test.each([
  ['research:r1', 'What changed in the Langfuse v4 public ingestion API? Cite sources.'],
  ['home:main', 'quack'],
  ['sleeper:L1:8:lineup', 'Week 8 lineup'],
  ['contracts:c1', 'Sleeper schedule endpoint'],
])('%s is headed by its own title, with its state on line 2', async (key, title) => {
  const { line1, line2 } = await header(key);
  expect(line1.textContent).toBe(title);
  expect(line2).toHaveTextContent(/^Idle/);
});

test('the bar holds back, Details, Pin and the menu, all labelled icon buttons; the source link is a menu item', async () => {
  const { bar } = await header(REVIEW);
  const actions = [within(bar).getByRole('link', { name: 'Sessions' }), ...within(bar).getAllByRole('button')];
  expect(actions.map((el) => el.getAttribute('aria-label'))).toEqual(['Sessions', 'Details', 'Pin', 'More actions']);
  for (const el of actions) {
    expect(el).not.toHaveTextContent(/\S/);
  }
  expect(actions[0]).toHaveAttribute('title', 'Sessions');
  expect(actions[1]).toHaveAttribute('title', 'Details');
  expect(actions[2]).toHaveAttribute('title', 'Pin');
  await userEvent.click(within(bar).getByRole('button', { name: 'More actions' }));
  const gh = within(bar).getByRole('menuitem', { name: 'Open on GitHub' });
  expect(gh).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/pull/2243');
  expect(gh).toHaveAttribute('target', '_blank');
  expect(gh).not.toHaveAttribute('download');
});

test("a contract session shows the catalog's title, a person's rename over the spec's name, and Rename edits that title", async () => {
  routes[`GET /sessions/contracts%3Ac9/asks?${new URLSearchParams({ pageSize: '1000', q: 'type:question state:resolved' })}`] = { asks: [] };
  routes['GET /apps/contracts/contracts'] = { contracts: [{ key: 'contracts:c9', title: 'research.report artifact', kind: 'json-schema', draft: 2, pendingApproval: true }] };
  const { line1 } = await header('contracts:c9', [sess('contracts:c9', { agent: 'contracts', title: 'Report contract' })]);
  expect(line1.textContent).toBe('Report contract');
  await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
  expect(within(screen.getByRole('dialog', { name: 'Rename session' })).getByLabelText('Title')).toHaveValue('Report contract');
});

test('header pin toggle, group badge, ticket link, and metadata dialogs patch session metadata', async () => {
  routes['PATCH /sessions/ui%3Aorg'] = { key: 'ui:org' };
  const row = sess('ui:org', {
    title: 'Sidebar tree',
    group: 'Web UI',
    pinned: true,
    ticket: { ref: 'quack#2841', url: 'https://github.com/fagerbergj/quack/issues/2841' },
    expectedDeliverables: [{ kind: 'github.pr' }],
  });
  const { bar, line2 } = await header('ui:org', [row]);
  expect(within(line2).getByText('Web UI')).toBeInTheDocument();
  expect(within(line2).getByRole('link', { name: 'Issue #2841 on GitHub' })).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/issues/2841');
  expect(line2.textContent).not.toContain('·');

  const unpinBtn = within(bar).getByRole('button', { name: 'Unpin' });
  expect(unpinBtn).toHaveAttribute('aria-pressed', 'true');
  await userEvent.click(unpinBtn);

  await userEvent.click(within(bar).getByRole('button', { name: 'More actions' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Move to group…' }));
  const groupDialog = screen.getByRole('dialog', { name: 'Move to group' });
  expect(within(groupDialog).getByRole('textbox', { name: /Group name/ })).toHaveValue('Web UI');
  await userEvent.click(within(groupDialog).getByRole('button', { name: 'Ungroup' }));
  expect(screen.queryByRole('dialog')).toBeNull();

  await userEvent.click(within(bar).getByRole('button', { name: 'More actions' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Ticket & deliverables…' }));
  const ticketDialog = screen.getByRole('dialog', { name: 'Ticket & deliverables' });
  expect(within(ticketDialog).getByRole('textbox', { name: /Ticket reference/ })).toHaveValue('quack#2841');
  await userEvent.type(within(ticketDialog).getByRole('textbox', { name: /Add deliverable kind/ }), 'mockup.html');
  await userEvent.click(within(ticketDialog).getByRole('button', { name: 'Add' }));
  await userEvent.click(within(ticketDialog).getByRole('button', { name: 'Save' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});
