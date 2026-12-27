import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { fill, goTo, iso, mountAt, openSession, seedHome, sent, useAppHarness } from './app-test-helpers.tsx';
import { ask, failedRun, FakeSocket, Fail, fetchMock, jsonRes, live, routes, sess } from './test-harness.ts';

useAppHarness();

const pendingAsks = { asks: [ask('gh:3', 'a/1', { createdAt: iso(1), toolCall: { tool: 'github_post_review', args: {} } })] };
const waiting = (key: string, over: object = {}, at = 1) => sess(key, { pendingAsks: 1, oldestAskAt: iso(at), ...over });
const asksRead = () => fetchMock.mock.calls.map(([u]) => new URL(String(u), 'http://x')).filter((u) => u.pathname === '/asks');
const patched = () => sent('PATCH');
const lastPost = () => patched().at(-1)![1];

const PROMPT = { question: 'What kind of document is this?', options: ['meeting', 'idea'], evidence: 'Agenda: standup', freeText: false };
const question = (prompt: object = {}, at = 1) => ask('gh:3', '7:type', { type: 'question', createdAt: iso(at), toolCall: undefined, prompt: { ...PROMPT, ...prompt } });
const pendingDecision = { asks: [question()] };
const ANSWER = 'PATCH /sessions/gh%3A3/asks/7%3Atype';
const failure = { step: 'decide', error: 'Validation failed for tool "decide":\n- summary: must not have more than 300 characters' };

const homeApprovals = async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:3')] };
  routes['GET /asks'] = pendingAsks;
  routes['PATCH /sessions/gh%3A3/asks/a%2F1'] = { ...pendingAsks.asks[0], state: 'resolved' };
  mountAt('#/', false);
  return screen.findByRole('button', { name: 'Approve gh:3' });
};

async function showFreeText() {
  const q = question({ title: 'Which kind?', options: ['meeting', 'idea', 'You decide'], freeText: true });
  routes['GET /sessions'] = { sessions: [waiting('gh:3')] };
  routes['GET /asks'] = { asks: [q] };
  routes[ANSWER] = { ...q, state: 'resolved' };
  mountAt('#/', false);
  return within(await screen.findByRole('region', { name: 'Question' }));
}

test('an idle session waiting on approval is in Needs you on the list, and Home reads it from one pending-asks query', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:3', { title: 'Old work' })] };
  routes['GET /asks'] = pendingAsks;
  mountAt('#/sessions', false);
  const needs = await screen.findByRole('region', { name: 'Needs you' });
  expect(within(needs).getByText('Waiting on you')).toBeInTheDocument();
  expect(asksRead()).toEqual([]);
  goTo('#/');
  const home = await screen.findByRole('region', { name: 'Approval' });
  expect(within(home).getByRole('link', { name: 'Old work wants to continue' })).toHaveAttribute('href', '#/s/gh%3A3');
  expect(within(home).getByText('github_post_review', { exact: false })).not.toBeVisible();
  expect(asksRead().map((u) => u.searchParams.get('q'))).toEqual(['state:pending']);
  expect(fetchMock.mock.calls.some(([u]) => /index\/|\/approvals|\/questions/.test(String(u)))).toBe(false);
});

test('Home reads no asks while no row has one pending', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:3', { title: 'Old work', state: 'running' })] };
  mountAt('#/', false);
  expect(await screen.findByRole('region', { name: 'Running' })).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
  expect(asksRead()).toEqual([]);
});

test('Home approve resolves the ask on its session, and the card goes before the next read', async () => {
  fireEvent.click(await homeApprovals());
  expect(patched()).toEqual([['sessions/gh%3A3/asks/a%2F1', { resolution: { choice: 'approve' } }]]);
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Approval' })).toBeNull());
  expect(fetchMock.mock.calls.some(([u, i]) => i?.method === 'POST' && /approvals/.test(String(u)))).toBe(false);
});

test('Home reject sends its reason with the resolution', async () => {
  await homeApprovals();
  fireEvent.click(screen.getByRole('button', { name: 'Reject gh:3' }));
  fill(screen.getByRole('textbox', { name: 'Reason' }), 'wrong repo');
  fireEvent.click(screen.getByRole('button', { name: 'Confirm reject gh:3' }));
  expect(lastPost()).toEqual({ resolution: { choice: 'reject', reason: 'wrong repo' } });
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Approval' })).toBeNull());
});

test('a decision the session says is unknown or already decided removes the stale card', async () => {
  const approve = await homeApprovals();
  fetchMock.mockImplementationOnce(async () => jsonRes({ error: 'unknown or already decided' }, 409));
  fireEvent.click(approve);
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Approval' })).toBeNull());
});

test('a decision on a withdrawn approval keeps the card and says why', async () => {
  const approve = await homeApprovals();
  const detail = "the request was withdrawn: the call's task ended without acting on it";
  fetchMock.mockImplementationOnce(async () => jsonRes({ status: 409, detail }, 409));
  fireEvent.click(approve);
  expect(await screen.findByRole('alert')).toHaveTextContent(detail);
  expect(screen.getByRole('region', { name: 'Approval' })).toBeInTheDocument();
});

test("a decision on an approval the person's own message withdrew removes the card with no error", async () => {
  const approve = await homeApprovals();
  const detail = "the request was withdrawn: a person's message reached the run while it waited";
  fetchMock.mockImplementationOnce(async () => jsonRes({ status: 409, detail }, 409));
  fireEvent.click(approve);
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Approval' })).toBeNull());
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a failed decision keeps the card with its error', async () => {
  const approve = await homeApprovals();
  fetchMock.mockImplementationOnce(async () => jsonRes({ error: 'session is down' }, 503));
  fireEvent.click(approve);
  expect(await screen.findByRole('alert')).toHaveTextContent('session is down');
  expect(screen.getByRole('region', { name: 'Approval' })).toBeInTheDocument();
});

test('Home shows a workflow question with its options, and an option resolves it', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:3', { title: 'Campaign Notes' })] };
  routes['GET /asks'] = pendingDecision;
  routes[ANSWER] = { ...question(), state: 'resolved' };
  mountAt('#/', false);
  expect(await screen.findByText('What kind of document is this?')).toBeInTheDocument();
  expect(screen.getByText('Agenda: standup')).not.toBeVisible();
  expect(screen.getByRole('link', { name: 'Campaign Notes' })).toHaveAttribute('href', '#/s/gh%3A3');
  fireEvent.click(screen.getByRole('button', { name: 'meeting' }));
  expect(patched()).toEqual([['sessions/gh%3A3/asks/7%3Atype', { resolution: { choice: 'meeting' } }]]);
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Question' })).toBeNull());
});

test('a structured question renders title, Markdown detail, suggested option first, You decide as a text button, and a Why fold', async () => {
  const q = question({ header: 'Errors', title: 'Error body for `404`?', detail: 'Callers parse **problem+json** today, see `errors.ts`.', options: ['Plain text', 'Problem JSON', 'You decide'], optionDescriptions: { 'Plain text': 'Smallest change.', 'Problem JSON': 'Typed, one more field.' }, suggested: 1 });
  routes['GET /sessions'] = { sessions: [waiting('gh:3')] };
  routes['GET /asks'] = { asks: [q] };
  mountAt('#/', false);
  const card = await screen.findByRole('region', { name: 'Question' });
  expect(within(card).getByText('Errors')).toBeInTheDocument();
  expect(within(card).getByText('404').tagName).toBe('CODE');
  expect(within(card).getByText('problem+json').tagName).toBe('STRONG');
  expect(within(card).getByText('errors.ts').tagName).toBe('CODE');
  const rows = within(card).getAllByRole('button');
  expect(rows.map((b) => b.textContent)).toEqual(['Problem JSONSuggestedTyped, one more field.', 'Plain textSmallest change.', 'You decide']);
  expect(within(card).getByText('Why this matters')).toBeInTheDocument();
  routes[ANSWER] = { ...q, state: 'resolved' };
  fireEvent.click(rows[0]!);
  expect(lastPost()).toEqual({ resolution: { choice: 'Problem JSON' } });
});

test('Add a note opens a note that goes with the option tapped, in one tap', async () => {
  const card = await showFreeText();
  fireEvent.click(card.getByRole('button', { name: 'Add a note' }));
  fill(card.getByLabelText('Note'), 'loose thought');
  fireEvent.click(card.getByRole('button', { name: 'idea' }));
  expect(lastPost()).toEqual({ resolution: { choice: 'idea', reason: 'loose thought' } });
});

test('an empty note sends the option alone', async () => {
  const card = await showFreeText();
  fireEvent.click(card.getByRole('button', { name: 'Add a note' }));
  fireEvent.click(card.getByRole('button', { name: 'idea' }));
  expect(lastPost()).toEqual({ resolution: { choice: 'idea' } });
});

test('Something else resolves with the typed text as both choice and text; a plain option click sends only the label', async () => {
  const card = await showFreeText();
  fireEvent.click(card.getByRole('button', { name: 'Something else…' }));
  expect(card.getByRole('button', { name: 'Send' })).toBeDisabled();
  fill(card.getByLabelText('Your answer'), 'a retro');
  fireEvent.click(card.getByRole('button', { name: 'Send' }));
  expect(lastPost()).toEqual({ resolution: { choice: 'a retro', text: 'a retro' } });
});

test('a plain option click on a free-text question is one step', async () => {
  const card = await showFreeText();
  fireEvent.click(card.getByRole('button', { name: 'meeting' }));
  expect(lastPost()).toEqual({ resolution: { choice: 'meeting' } });
});

test('a question that does not allow free text shows no note or Something else', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:3')] };
  routes['GET /asks'] = { asks: [question({ title: 'Which kind?' })] };
  mountAt('#/', false);
  const card = within(await screen.findByRole('region', { name: 'Question' }));
  expect(card.queryByRole('button', { name: 'Add a note' })).toBeNull();
  expect(card.queryByRole('button', { name: 'Something else…' })).toBeNull();
});

test('a question without title keeps the plain layout and Evidence fold', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:3')] };
  routes['GET /asks'] = pendingDecision;
  mountAt('#/', false);
  const card = await screen.findByRole('region', { name: 'Question' });
  expect(within(card).getByText('Evidence')).toBeInTheDocument();
  expect(within(card).queryByText('Suggested')).toBeNull();
  expect(within(card).getByRole('button', { name: 'meeting' })).toHaveTextContent(/^meeting$/);
});

test('a re-asked question with a newer createdAt shows again after the first was answered', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:3')] };
  routes['GET /asks'] = pendingDecision;
  routes[ANSWER] = { ...question(), state: 'resolved' };
  mountAt('#/', false);
  const first = await screen.findByRole('button', { name: 'meeting' });
  routes['GET /sessions'] = { sessions: [waiting('gh:3', {}, 2)] };
  routes['GET /asks'] = { asks: [question({}, 2)] };
  fireEvent.click(first);
  await waitFor(() => expect(asksRead()).toHaveLength(2));
  expect(await screen.findByRole('region', { name: 'Question' })).toBeInTheDocument();
});

test('a failed answer keeps the question card and shows the error', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:3')] };
  routes['GET /asks'] = pendingDecision;
  routes[ANSWER] = new Fail(409, { title: 'Conflict', detail: 'refused by the server' });
  mountAt('#/', false);
  fireEvent.click(await screen.findByRole('button', { name: 'meeting' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('refused by the server');
  expect(screen.getByRole('region', { name: 'Question' })).toBeInTheDocument();
});

test('a session waiting on a question is in Needs you, and its view shows the question card from its socket', async () => {
  routes['GET /sessions'] = { sessions: [waiting('ui:u1')] };
  const ws = await openSession();
  ws.frame({ type: 'standing', questions: [{ id: '7:type', question: 'What kind of document is this?', options: ['meeting', 'idea'], evidence: null, askedAt: 1 }], failures: [], approvals: [] });
  const needs = await screen.findByRole('region', { name: 'Needs you' });
  expect(within(needs).getByText('Waiting on you')).toBeInTheDocument();
  expect(asksRead()).toEqual([]);
  const card = await screen.findByRole('region', { name: 'Question' });
  expect(within(card).getByText('NEEDS YOU')).toBeInTheDocument();
  expect(within(card).getByRole('button', { name: 'idea' })).toBeInTheDocument();
});

test('a failed run shows Failed in the header and a card with the step, the first error line and Run again', async () => {
  routes['GET /sessions'] = { sessions: [sess('ui:u1')] };
  const ws = await openSession();
  ws.frame({ type: 'standing', questions: [], failures: [failure], approvals: [] });
  const card = await screen.findByRole('region', { name: 'Failed run' });
  expect(within(card).getByText('decide')).toBeInTheDocument();
  expect(within(card).getByText('Validation failed for tool "decide":')).toBeInTheDocument();
  await userEvent.click(within(card).getByText('Full error'));
  expect(within(card).getByText(/must not have more than 300 characters/)).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('Failed at decide');
  routes['POST /sessions/ui%3Au1/resume'] = { submissionId: '2', status: 'placed' };
  fireEvent.click(within(card).getByRole('button', { name: 'Run again' }));
  expect(fetchMock).toHaveBeenCalledWith('sessions/ui%3Au1/resume', { method: 'POST', redirect: 'manual' });
  ws.frame({ type: 'standing', questions: [], failures: [], approvals: [] });
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Failed run' })).toBeNull());
  expect(screen.getByRole('status')).toHaveTextContent('Idle');
});

test('a failed run that cannot resume shows why, and Copy error copies the whole error', async () => {
  routes['GET /sessions'] = { sessions: [sess('ui:u1')] };
  routes['POST /sessions/ui%3Au1/resume'] = new Fail(409, { title: 'Conflict', detail: 'no failed run to resume' });
  const ws = await openSession();
  ws.frame({ type: 'standing', questions: [], failures: [failure], approvals: [] });
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const card = await screen.findByRole('region', { name: 'Failed run' });
  fireEvent.click(within(card).getByRole('button', { name: 'Copy error' }));
  expect(writeText).toHaveBeenCalledWith(failure.error);
  fireEvent.click(within(card).getByRole('button', { name: 'Run again' }));
  expect(await within(card).findByRole('alert')).toHaveTextContent('no failed run to resume');
});

test('a session whose last run failed is under Needs you with its step and the error first line, read from its row', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:3', { title: 'Trade finder', ...failedRun(failure.step, failure.error) })] };
  mountAt('#/sessions', false);
  const needs = await screen.findByRole('region', { name: 'Needs you' });
  expect(within(needs).getByText('Run failed at decide: Validation failed for tool "decide":')).toBeInTheDocument();
  expect(fetchMock.mock.calls.filter(([u]) => /^(index|asks)/.test(String(u)))).toEqual([]);
});

test('a failed last run is not listed as failed while a new run works on it', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:3', { title: 'Trade finder', state: 'running', ...failedRun(failure.step, failure.error) })] };
  mountAt('#/sessions', false);
  const running = await screen.findByRole('region', { name: 'Running' });
  expect(within(running).getByRole('link', { name: /Trade finder/ })).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
});

test('Home pond goes still when a session has failed', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:3', { title: 'Trade finder', ...failedRun(failure.step, failure.error) })] };
  mountAt('#/', false);
  await screen.findByText('Run failed at decide: Validation failed for tool "decide":');
  expect(screen.getByText('What do you need?').closest('.pond')).toHaveClass('still');
});

test('Home pond keeps swimming when nothing has failed', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:3', { title: 'Trade finder' })] };
  mountAt('#/', false);
  const pond = (await screen.findByText('What do you need?')).closest('.pond');
  expect(pond).not.toHaveClass('still');
  expect(pond?.querySelector('.swimmer')).not.toBeNull();
});

test('a Home approval card reads its tool call from the ask, details behind a disclosure', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:1', { state: 'running' })] };
  routes['GET /asks'] = { asks: [ask('gh:1', 'a', { toolCall: { tool: 'push', args: { branch: 'main' } } })] };
  mountAt('#/', false);
  expect(await screen.findByRole('button', { name: 'Approve gh:1' })).toBeInTheDocument();
  expect(screen.getByText('gh:1 wants to continue')).toBeInTheDocument();
  expect(screen.getByText('Raw parameters').closest('details')).toHaveTextContent('branchmain');
  expect(screen.getByText('push')).not.toBeVisible();
});

test('a failed load shows its error on Home', async () => {
  routes['GET /sessions'] = new Fail(503, { title: 'Unavailable', detail: 'index down' });
  mountAt('#/', false);
  expect(await screen.findAllByRole('alert')).not.toHaveLength(0);
});

test('a double-click on Approve resolves once', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:3')] };
  routes['GET /asks'] = pendingAsks;
  mountAt('#/', false);
  const approve = await screen.findByRole('button', { name: 'Approve gh:3' });
  fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
  await userEvent.dblClick(approve);
  expect(fetchMock.mock.calls.filter(([, i]) => i?.method === 'PATCH')).toHaveLength(1);
  expect(approve).toHaveTextContent('Approving…');
  expect(screen.getByRole('button', { name: 'Reject gh:3' })).toBeDisabled();
  expect(approve.closest('section')).toHaveAttribute('aria-busy', 'true');
});

test('an open question card keeps counting its age while the session is quiet', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  try {
    vi.setSystemTime(new Date('2026-11-01T01:05:00.000Z'));
    const ws = await openSession();
    ws.frame({ type: 'standing', questions: [{ id: '7:type', question: 'Which?', options: ['a'], evidence: null, askedAt: Date.parse('2026-11-01T01:04:00.000Z') }], failures: [], approvals: [] });
    const card = screen.getByRole('region', { name: 'Question' });
    expect(within(card).getByText('1m')).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(120_000));
    expect(within(card).getByText('3m')).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test('Home shows what needs you and what is running, each linking to its session', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:1', { title: 'Needs a look' }), sess('gh:2', { title: 'Busy one', state: 'running' }), sess('gh:3', { title: 'Old work' })] };
  routes['GET /asks'] = { asks: [ask('gh:1', 'a')] };
  mountAt('#/', false);
  const needs = await screen.findByRole('region', { name: 'Needs you' });
  expect(within(needs).getByRole('link', { name: 'Needs a look wants to continue' })).toHaveAttribute('href', '#/s/gh%3A1');
  const running = screen.getByRole('region', { name: 'Running' });
  expect(within(running).getByRole('link', { name: /Busy one/ })).toHaveAttribute('href', '#/s/gh%3A2');
  expect(within(running).getByRole('link', { name: 'All sessions' })).toHaveAttribute('href', '#/sessions');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('Old work')).toBeNull();
});

test('Home shows a Home conversation card when home:main exists and omits standalone All sessions when idle', async () => {
  routes['GET /sessions'] = { sessions: [sess('home:main', { title: 'quack', lastActivity: '2026-04-12T10:00:00.000Z' })] };
  mountAt('#/', false);
  const homeLink = await screen.findByRole('link', { name: /Home conversation/ });
  expect(homeLink).toHaveAttribute('href', '#/s/home%3Amain');
  expect(screen.queryByRole('link', { name: 'All sessions' })).toBeNull();
});

test('an approval with a summary reads in plain words and keeps the raw call behind Details', async () => {
  routes['GET /sessions'] = { sessions: [waiting('home:h1', { title: 'Waivers', state: 'running' })] };
  routes['GET /asks'] = { asks: [ask('home:h1', 'a', { toolCall: { tool: 'start', args: { summary: 'Process waivers for week 9' } } })] };
  mountAt('#/', false);
  const card = await screen.findByRole('region', { name: 'Approval' });
  expect(within(card).getAllByText('Process waivers for week 9')[0]).toBeInTheDocument();
  expect(within(card).getByText('start', { exact: false })).not.toBeVisible();
});

test('a failed session that is not running is on Home with Run again; a running one is not', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:3', { title: 'Trade finder', ...failedRun(failure.step, failure.error) }), sess('gh:4', { title: 'Retrying', state: 'running', ...failedRun(failure.step, failure.error) })] };
  routes['POST /sessions/gh%3A3/resume'] = { resumed: true };
  mountAt('#/', false);
  const card = await screen.findByRole('region', { name: 'Failed run' });
  expect(screen.getAllByRole('region', { name: 'Failed run' })).toHaveLength(1);
  fireEvent.click(within(card).getByRole('button', { name: 'Run Trade finder again' }));
  expect(fetchMock.mock.calls.some(([u, i]) => u === 'sessions/gh%3A3/resume' && i?.method === 'POST')).toBe(true);
});

test('the Home box opens a home: session for the quack agent and seeds its first message', async () => {
  seedHome();
  mountAt('#/', false);
  const send = screen.getByRole('button', { name: 'Send' });
  expect(send).toBeDisabled();
  fill(screen.getByRole('textbox', { name: 'What do you need?' }), 'how did the review go?');
  fireEvent.click(send);
  await waitFor(() => expect(FakeSocket.all[0]?.url).toMatch(/\/sessions\/home%3Amain\/ws\?agent=quack$/));
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('how did the review go?');
  expect(screen.getByRole('heading', { name: 'quack' })).toBeInTheDocument();
  expect(document.querySelector('a[aria-label="Home"]')).toHaveAttribute('href', '#/');
});

test('in a home: conversation the header reads quack and a confirm row shows what it will start', async () => {
  routes['GET /sessions'] = { sessions: [sess('home:h1', { title: 'Waivers', agent: 'quack' })] };
  (live['home%3Ah1'] ??= {}).approvals = [{ id: 'a', tool: 'start', args: { summary: 'Process waivers for week 9' }, requestedAt: 1 }];
  (live['home%3Ah1'] ??= {}).artifacts = [];
  mountAt('#/s/home%3Ah1', false);
  FakeSocket.all[0]!.open();
  const card = await screen.findByRole('region', { name: 'Approval' });
  expect(within(card).getAllByText('Process waivers for week 9')[0]).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'quack' })).toBeInTheDocument();
});

test('archived sessions stay out of Home', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:1', { title: 'Live one', state: 'running' }), sess('gh:2', { title: 'Shelved', state: 'archived' })] };
  mountAt('#/', false);
  expect(await screen.findByRole('link', { name: /Live one/ })).toBeInTheDocument();
  expect(screen.queryByText(/Shelved/)).toBeNull();
});

test('a Home approval card says what it will do, from the args the ask carries', async () => {
  routes['GET /sessions'] = { sessions: [waiting('gh:1', { title: 'Fix the typo' })] };
  const args = { summary: 'Push 1 commit(s) to fix-typo of o/r#1: docs: fix typo', commits: 'abc1234 docs: fix typo' };
  routes['GET /asks'] = { asks: [ask('gh:1', 'a', { toolCall: { tool: 'deliver', args } })] };
  mountAt('#/', false);
  const needs = await screen.findByRole('region', { name: 'Needs you' });
  expect(within(needs).getAllByText(args.summary)[0]).toBeInTheDocument();
  expect(within(needs).getByText(/abc1234 docs: fix typo/)).toBeInTheDocument();
});
