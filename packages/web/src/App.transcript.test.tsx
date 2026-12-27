import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { accept, fill, ledgerOf, openSession, reject, seedHome, startFromHome, useAppHarness } from './app-test-helpers.tsx';
import { assistant, entry, FakeSocket, Fail, fetchMock, item, live, routes, snapshot, view } from './test-harness.ts';

useAppHarness();

test('renders the snapshot transcript, then streamed events', async () => {
  const ws = await openSession();
  ws.frame(snapshot({ entries: [entry('e1', [{ role: 'user', content: 'hi', timestamp: 1 }])] }));
  expect(screen.getByRole('article', { name: 'You' })).toHaveTextContent('hi');
  expect(screen.getByRole('status')).toHaveTextContent('Idle');

  ws.frame(view({ run: true, message: assistant([{ type: 'text', text: 'He' }]) }));
  expect(screen.getByRole('status')).toHaveTextContent('Running');
  ws.frame(view({ run: true, message: assistant([{ type: 'text', text: 'Hello' }]) }));
  expect(screen.getByRole('article', { name: 'Assistant' })).toHaveTextContent('Hello');

  const call = { type: 'toolCall', id: 't1', name: 'bash', arguments: { cmd: 'ls' } };
  const final = entry('e2', [assistant([{ type: 'text', text: 'Hello' }, call])]);
  const result = entry('e3', [{ role: 'toolResult', toolCallId: 't1', toolName: 'bash', content: [{ type: 'text', text: 'a.txt' }], isError: false, timestamp: 2 }]);
  ws.frame(view({ entries: [entry('e1', [{ role: 'user', content: 'hi', timestamp: 1 }]), final, result] }));
  expect(screen.getAllByRole('article', { name: 'Assistant' })).toHaveLength(1);
  const work = screen.getByText('Worked (1 tool)');
  expect(work).toHaveAttribute('title', 'bash');
  expect(work.closest('details')).not.toHaveAttribute('open');
  expect(screen.getByRole('status')).toHaveTextContent('Idle');
});

test('a running tool call shows as running with its arguments, and its step in plain words', async () => {
  const ws = await openSession();
  const call = { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'a/b/notes.md' } };
  ws.frame(view({ entries: [entry('a', [assistant([call])])], run: true, tools: [{ callId: 't1', name: 'read', status: 'running' }] }));
  expect(screen.getByText('Reading notes.md')).toBeInTheDocument();
  const row = screen.getByText('read').closest('details')!;
  expect(within(row.querySelector('summary')!).getByText('running')).toBeInTheDocument();
  expect(row).toHaveTextContent('patha/b/notes.md');
});

test('a transcript longer than the window offers earlier and missing messages, and asks the server for them', async () => {
  const ws = await openSession();
  ws.frame({ ...view(), items: [{ kind: 'earlier' }, item(entry('e5', [{ role: 'user', content: 'five', timestamp: 5 }])), { kind: 'gap', after: 5, upTo: 9 }, item(entry('e9', [{ role: 'user', content: 'nine', timestamp: 9 }]))] });
  fireEvent.click(screen.getByRole('button', { name: 'Load earlier messages' }));
  fireEvent.click(screen.getByRole('button', { name: 'Load missing messages' }));
  expect(ws.sent).toEqual([{ type: 'earlier' }, { type: 'gap', after: 5, upTo: 9 }]);
  expect(screen.getAllByRole('article', { name: 'You' })).toHaveLength(2);
});

test('tool calls show a summary, expand to arguments and output, truncate long output, and mark errors', async () => {
  const ws = await openSession();
  const call = (id: string, name: string, args: object) => ({ type: 'toolCall', id, name, arguments: args });
  const result = (id: string, name: string, text: string, isError = false) =>
    entry(`r${id}`, [{ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError, timestamp: 2 }]);
  ws.frame(snapshot({
    entries: [
      entry('a', [assistant([{ type: 'thinking', thinking: 'weighing options' }, { type: 'thinking', thinking: '' }, call('t1', 'web_search', { query: 'quack ducks', limit: 3 }), call('t2', 'bash', { cmd: 'false' })])]),
      result('t1', 'web_search', 'x'.repeat(2500)),
      result('t2', 'bash', 'exit 1\nboom', true),
    ],
  }));
  const summary = screen.getByText('Worked (2 tools)');
  expect(summary).toHaveAttribute('title', 'web_search, bash');
  const group = summary.closest('details')!;
  expect(group).not.toHaveAttribute('open');
  expect(within(group).getByText('weighing options')).toBeInTheDocument();

  const search = within(group).getByText('web_search').closest('details')!;
  expect(within(search.querySelector('summary')!).getByText('quack ducks')).toBeInTheDocument();
  expect(within(search.querySelector('summary')!).getByText('3 k chars')).toBeInTheDocument();
  expect(search).not.toHaveAttribute('open');
  await userEvent.click(within(search).getByText('web_search'));
  expect(search).toHaveAttribute('open');
  expect(search).toHaveTextContent('limit3');
  expect(search.querySelectorAll('pre')[0]!.textContent).toHaveLength(2003);
  fireEvent.click(within(search).getByRole('button', { name: 'Show all (2500 characters)' }));
  expect(search.querySelectorAll('pre')[0]!.textContent).toHaveLength(2500);

  const bad = within(group).getByText('bash').closest('details')!;
  expect(within(bad.querySelector('summary')!).getByText('error')).toBeInTheDocument();
  expect(bad).toHaveTextContent('boom');
});

test('a call whose arguments were not valid JSON shows the parse error', async () => {
  const ws = await openSession();
  const call = { type: 'toolCall', id: 't9', name: 'bash', arguments: {}, argumentsError: 'Unexpected token } at 4' };
  ws.frame(snapshot({ entries: [entry('a', [assistant([call])])] }));
  expect(screen.getByText('bash').closest('details')!.querySelector('pre')).toHaveTextContent('Unexpected token } at 4');
});

test('a compaction entry is a muted collapsed line with its summary rendered, not a user bubble', async () => {
  const ws = await openSession();
  const summary = 'The conversation history before this point was compacted.\n\n## Goal\n\n- [x] ship it';
  ws.frame(snapshot({ entries: [{ ...entry('c', [{ role: 'user', content: summary, timestamp: 5 }]), kind: 'pi.compaction' }] }));
  expect(screen.queryByRole('article', { name: 'You' })).toBeNull();
  const line = screen.getByText('Earlier conversation summarized').closest('details')!;
  expect(line).not.toHaveAttribute('open');
  expect(within(line).getByRole('heading', { name: 'Goal' })).toBeInTheDocument();
  expect(line.querySelector('time')).toHaveAttribute('datetime', new Date(5).toISOString());
});

test('user messages render markdown inside the bubble', async () => {
  const ws = await openSession();
  ws.frame(snapshot({ entries: [entry('u', [{ role: 'user', content: '## Review\n\nsee [the PR](https://github.com/o/r/pull/1)', timestamp: 1 }])] }));
  const bubble = screen.getByRole('article', { name: 'You' });
  expect(within(bubble).getByRole('heading', { name: 'Review' })).toBeInTheDocument();
  const link = within(bubble).getByRole('link', { name: 'the PR' });
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', expect.stringContaining('noreferrer'));
});

test('markdown tool output renders with a toggle to raw; the delivery link is not read from its tool text', async () => {
  const ws = await openSession();
  const call = (id: string, name: string) => ({ type: 'toolCall', id, name, arguments: { version: 1 } });
  const res = (id: string, name: string, text: string) => entry(`r${id}`, [{ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: 2 }]);
  ws.frame(snapshot({
    entries: [
      entry('a', [assistant([call('s', 'submit_review')])]),
      res('s', 'submit_review', '## Takeaway\n\n- fine\nPosted as APPROVE: https://github.com/o/r/pull/1#pullrequestreview-9'),
    ],
  }));
  const submit = screen.getByText('submit_review').closest('details')!;
  expect(within(submit).getByRole('heading', { name: 'Takeaway' })).toBeInTheDocument();
  fireEvent.click(within(submit).getByRole('button', { name: 'Raw' }));
  expect(submit.querySelectorAll('pre')[0]).toHaveTextContent('## Takeaway');
  expect(screen.queryByRole('link', { name: 'Posted ↗' })).toBeNull();
});

test('the header shows the token total and Waiting on you for a pending approval', async () => {
  (live['ui%3Au1'] ??= {}).approvals = [{ id: 'a', tool: 'bash', args: {}, requestedAt: 1 }];
  const ws = await openSession();
  ws.frame(snapshot({ usage: { models: { 'p/m': { input: 1200, output: 300 } }, tools: {} } }));
  expect(await screen.findByRole('status')).toHaveTextContent('Waiting on you');
  expect(screen.getByText('2k tokens')).toBeInTheDocument();
});

test("a GitHub session's menu opens the pull request in a new tab", async () => {
  (live['github%3Ao%2Fr%231'] ??= {}).approvals = [];
  (live['github%3Ao%2Fr%231'] ??= {}).artifacts = [];
  location.hash = '#/s/github%3Ao%2Fr%231';
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
  const item = screen.getByRole('menuitem', { name: 'Open on GitHub' });
  expect(item).toHaveAttribute('href', 'https://github.com/o/r/pull/1');
  expect(item).toHaveAttribute('target', '_blank');
  expect(item).not.toHaveAttribute('download');
});

test('a send while a run works is a server-side follow-up shown as a chip; Send now steers it and the cross withdraws it', async () => {
  const ws = await openSession();
  ws.frame(snapshot());
  const box = () => screen.getByRole('textbox', { name: 'Message' });
  const send = (t: string) => {
    fill(box(), t);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  };
  send('first');
  expect(ws.sent).toEqual([{ type: 'input', requestId: expect.any(String), input: 'first' }]);
  accept(ws);
  await waitFor(() => expect(box()).toHaveValue(''));

  ws.frame(view({ run: true }));
  expect(screen.queryByRole('group', { name: 'While the agent is working' })).toBeNull();
  expect(box()).toHaveAttribute('placeholder', 'Message (sends after this step)');
  send('turn left');
  expect(ws.sent[1]).toEqual({ type: 'input', requestId: expect.any(String), input: 'turn left', whenBusy: 'followUp' });
  accept(ws);
  await waitFor(() => expect(box()).toHaveValue(''));
  expect(screen.queryByText('Queued')).toBeNull();

  ws.frame({ type: 'queued', items: [{ id: 's1', text: 'turn left' }, { id: 's2', text: 'never mind' }] });
  expect(screen.getByText('turn left')).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: 'Send now' })[0]!);
  expect(ws.sent[2]).toEqual({ type: 'steer', id: 's1' });
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove queued message' })[1]!);
  expect(ws.sent[3]).toEqual({ type: 'withdraw', id: 's2' });
  ws.frame({ type: 'queued', items: [] });
  expect(screen.queryByText('Queued')).toBeNull();
});

test('the first message of a review session is the PR card, with the files and checks the service attached', async () => {
  const key = 'github%3Ao%2Fr%231';
  const text = 'Review pull request o/r#1 (label quack:review).\nTitle: Cost per run\nHead: 9f43b50aaaa on feat/x; base: v1\n\nWhat changed';
  (live[key] ??= {}).artifacts = [];
  (live[key] ??= {}).approvals = [];
  routes[`GET /sessions/${key}/meta`] = { meta: [{ id: '9f43b50aaaa', files: [{ path: 'a.ts', additions: 3, deletions: 1 }] }] };
  const ws = await openSession(key);
  ws.frame(snapshot({ entries: [entry('u', [{ role: 'user', content: text, timestamp: 1 }])] }));
  const card = await screen.findByRole('region', { name: 'Pull request' });
  expect(within(card).getByText('Cost per run')).toBeInTheDocument();
  expect(await within(card).findByText('1 file')).toBeInTheDocument();
  expect(screen.queryByText(/Review pull request/)).toBeNull();
});

test('shows a server error frame', async () => {
  const ws = await openSession();
  ws.frame({ type: 'error', error: 'input is too long' });
  expect(screen.getByRole('alert')).toHaveTextContent('input is too long');
});

test('an assistant entry with only an errorMessage renders the error', async () => {
  const ws = await openSession();
  const err = entry('e9', [{ ...assistant([]), stopReason: 'error', errorMessage: 'Provider is not configured' }]);
  ws.frame(snapshot({ entries: [err] }));
  expect(screen.getByText('Error: Provider is not configured')).toBeInTheDocument();
});

test('a send on a closed socket keeps the input and says so', async () => {
  (live['ui%3Au1'] ??= {}).approvals = [];
  const ws = await openSession();
  ws.frame(snapshot());
  ws.readyState = 3;
  fill(screen.getByRole('textbox', { name: 'Message' }), 'lost?');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(ws.sent).toEqual([]);
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('lost?');
  expect(screen.getByRole('alert')).toHaveTextContent('Disconnected');
});

test('Abort shows only while a run is in progress and posts to the abort route', async () => {
  routes['POST /sessions/ui%3Au1/abort'] = { aborted: true };
  const ws = await openSession();
  ws.frame(snapshot());
  expect(screen.queryByRole('button', { name: 'Abort' })).toBeNull();
  ws.frame(view({ run: true }));
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Stop' }));
  expect(fetchMock).toHaveBeenCalledWith('sessions/ui%3Au1/abort', { method: 'POST', redirect: 'manual' });
  ws.frame(view({}));
  expect(screen.queryByRole('button', { name: 'Abort' })).toBeNull();
});

test('a failed abort is reported', async () => {
  routes['POST /sessions/ui%3Au1/abort'] = new Fail(409, { title: 'Conflict', detail: 'refused by the server' });
  const ws = await openSession();
  ws.frame(snapshot({ run: {} }));
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Stop' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('refused by the server');
});

test('a dropped socket reconnects with backoff and the new snapshot replaces the transcript', () => {
  vi.useFakeTimers();
  try {
    location.hash = '#/s/ui%3Au1';
    render(<App />);
    const first = FakeSocket.all[0]!;
    first.open();
    first.frame(snapshot({ entries: [entry('e1', [{ role: 'user', content: 'hi', timestamp: 1 }])] }));
    act(() => first.onclose?.());
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting');

    act(() => void vi.advanceTimersByTime(999));
    expect(FakeSocket.all).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(1));
    expect(FakeSocket.all).toHaveLength(2);

    act(() => FakeSocket.all[1]!.onclose?.());
    act(() => void vi.advanceTimersByTime(1999));
    expect(FakeSocket.all).toHaveLength(2);
    act(() => void vi.advanceTimersByTime(1));
    expect(FakeSocket.all).toHaveLength(3);

    const third = FakeSocket.all[2]!;
    third.open();
    third.frame(snapshot({ entries: [entry('e1', [{ role: 'user', content: 'hi', timestamp: 1 }]), entry('e2', [assistant([{ type: 'text', text: 'there' }])])] }));
    expect(screen.getByRole('status')).toHaveTextContent('Idle');
    expect(screen.getAllByRole('article', { name: 'You' })).toHaveLength(1);
    expect(screen.getAllByRole('article', { name: 'Assistant' })).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test('assistant text renders as markdown with a table, highlighted code and citation chips; calls collapse into one card', async () => {
  const ws = await openSession();
  const md = '## Result\n\n| Server | Gain |\n| --- | --- |\n| vLLM | 1.9x |\n\nSee [S9] and `TP=4`.\n\n```ts\nconst x = 1;\n```';
  const call = (id: string, name: string) => ({ type: 'toolCall', id, name, arguments: { q: id } });
  const res = (id: string, name: string) => entry(`r${id}`, [{ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 4000 }]);
  ws.frame(snapshot({
    entries: [
      entry('u', [{ role: 'user', content: 'compare', timestamp: 1 }]),
      entry('a', [assistant([{ type: 'text', text: md }, call('c1', 'web_search'), call('c2', 'web_fetch'), call('c3', 'web_fetch')])]),
      res('c1', 'web_search'), res('c2', 'web_fetch'), res('c3', 'web_fetch'),
    ],
  }));
  const reply = screen.getByRole('article', { name: 'Assistant' });
  expect(within(reply).getByRole('heading', { name: 'Result' })).toBeInTheDocument();
  expect(within(reply).getByRole('table')).toHaveTextContent('vLLM');
  expect(reply.querySelector('.cite')).toHaveTextContent('S9');
  await waitFor(() => expect(reply.querySelector('pre code.hljs .hljs-keyword')).toHaveTextContent('const'));
  expect(screen.getByText('Worked 4 s (3 tools)')).toHaveAttribute('title', 'web_search, web_fetch ×2');
});

test('a malformed socket frame is skipped and later frames still apply', async () => {
  const ws = await openSession();
  ws.frame(snapshot());
  act(() => ws.onmessage?.({ data: '{not json' }));
  ws.frame(view({ run: true }));
  expect(screen.getByRole('status')).toHaveTextContent('Running');
});

describe('images', () => {
  const photo = new File(['x'], 'cat.png', { type: 'image/png' });

  beforeEach(() => {
    vi.stubGlobal('createImageBitmap', async () => ({ width: 4000, height: 1000, close() {} }));
    HTMLCanvasElement.prototype.getContext = (() => ({ fillRect() {}, drawImage() {} })) as never;
    HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,QUJD';
  });

  test('attaching shows a thumbnail with a remove button, and sending carries the image', async () => {
    const ws = await openSession();
    await userEvent.upload(screen.getByTestId('attach-input'), photo);
    expect(await screen.findByRole('img', { name: 'Attached image 1' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove image 1' }));
    expect(screen.queryByRole('img', { name: 'Attached image 1' })).toBeNull();
    await userEvent.upload(screen.getByTestId('attach-input'), photo);
    await screen.findByRole('img', { name: 'Attached image 1' });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(ws.sent).toEqual([{ type: 'input', requestId: expect.any(String), input: '', images: [{ data: 'QUJD', mimeType: 'image/jpeg' }] }]);
    accept(ws);
    await waitFor(() => expect(screen.queryByRole('img', { name: 'Attached image 1' })).toBeNull());
  });

  test('an image-only first send on an empty Home says to write a message and starts nothing', async () => {
    render(<App />);
    await userEvent.upload(await screen.findByTestId('attach-input'), photo);
    await screen.findByRole('img', { name: 'Attached image 1' });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Write a message to start the conversation.');
    expect(FakeSocket.all).toEqual([]);
  });

  test('a photo attached on Home seeds the home:main session and clears once accepted', async () => {
    seedHome();
    render(<App />);
    fill(await screen.findByRole('textbox', { name: 'What do you need?' }), 'what is this?');
    await userEvent.upload(screen.getByTestId('attach-input'), photo);
    await screen.findByRole('img', { name: 'Attached image 1' });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(FakeSocket.all[0]?.url).toMatch(/\/sessions\/home%3Amain\/ws\?agent=quack$/));
    const sock = FakeSocket.all[0]!;
    expect(screen.getByRole('img', { name: 'Attached image 1' })).toBeInTheDocument();
    sock.open();
    await waitFor(() => expect(sock.sent).toEqual([{ type: 'input', requestId: expect.any(String), input: 'what is this?', images: [{ data: 'QUJD', mimeType: 'image/jpeg' }], whenBusy: 'followUp' }]));
    accept(sock);
    await waitFor(() => expect(screen.queryByRole('img', { name: 'Attached image 1' })).toBeNull());
  });

  test('answers that cross resolve the send they name', async () => {
    await startFromHome('review it');
    const sock = FakeSocket.all[0]!;
    sock.open();
    await waitFor(() => expect(sock.sent).toHaveLength(1));
    fill(screen.getByRole('textbox', { name: 'Message' }), 'review it now');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(sock.sent).toHaveLength(2);
    reject(sock, 'nope', 1);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('review it now');
    accept(sock, 0);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(''));
  });

  test('a send the server rejects keeps the text and the thumbnails', async () => {
    const ws = await openSession();
    fill(screen.getByRole('textbox', { name: 'Message' }), 'what is this?');
    await userEvent.upload(screen.getByTestId('attach-input'), photo);
    await screen.findByRole('img', { name: 'Attached image 1' });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    reject(ws, 'Images need an image model: none');
    expect(await screen.findByRole('alert')).toHaveTextContent('Images need an image model');
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('what is this?');
    expect(screen.getByRole('img', { name: 'Attached image 1' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
  });

  test('a fifth image is refused with a message', async () => {
    await openSession();
    await userEvent.upload(screen.getByTestId('attach-input'), [photo, photo, photo, photo, photo]);
    expect(await screen.findByRole('alert')).toHaveTextContent('At most 4 images per message.');
    expect(screen.getAllByRole('img')).toHaveLength(4);
  });

  test('a view with an image renders its thumbnail, and a tap opens it full size', async () => {
    const ws = await openSession();
    ws.frame(snapshot({ entries: [entry('e1', [{ role: 'user', content: [{ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }, { type: 'text', text: 'what is this?\n\n[Attached images attachments/1-1.jpg. You cannot see images.]' }], timestamp: 1 }])] }));
    const you = screen.getByRole('article', { name: 'You' });
    expect(you).toHaveTextContent('what is this?');
    expect(you).not.toHaveTextContent('Attached images');
    fireEvent.click(within(you).getByRole('button', { name: 'Open image 1' }));
    expect(screen.getByRole('img', { name: 'Full size' })).toHaveAttribute('src', 'data:image/jpeg;base64,QUJD');
    fireEvent.click(screen.getByRole('button', { name: 'Close image' }));
    expect(screen.queryByRole('img', { name: 'Full size' })).toBeNull();
  });
});

describe('the session page as a ledger', () => {
  const at = (ts: number, content: object[]) => ({ ...assistant(content), timestamp: ts });
  const call = (id: string, name: string) => ({ type: 'toolCall', id, name, arguments: {} });
  const result = (id: string, name: string, ts: number) => ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: ts });
  const check = (id: string, met: number | null, notes: string[] = []) => ({ criterion: 'c', id, label: `Label ${id}`, weight: 2, met, notes });
  const fail = { passed: false, gatesFailed: [], score: 0.4, checks: [check('cites', 0, ['Finding 2 has no line number.']), check('tone', 1)] };
  const pass = { passed: true, gatesFailed: [], score: 1, checks: [check('cites', 1), check('tone', 1)] };
  const review = (version: number, sealedAt: number, verdict: object) => ({ kind: 'github.review', version, hash: `h${version}`, content: `body ${version}`, sealedAt, verdict });
  const entries = [
    entry('e1', [{ role: 'user', content: 'review it', timestamp: 10 }]),
    entry('e2', [at(20, [call('a', 'read'), call('b', 'submit_review')]), result('a', 'read', 25), result('b', 'submit_review', 40)]),
    entry('e3', [at(50, [call('c', 'bash'), call('d', 'submit_review')]), result('c', 'bash', 55), result('d', 'submit_review', 80)]),
    entry('e4', [at(90, [{ type: 'text', text: 'All done.' }])]),
  ];

  test('each version sits in time order between the work around it, and a revised version says which try it was in its tooltip', async () => {
    (live['ui%3Au1'] ??= {}).artifacts = [review(1, 30, fail), review(2, 70, pass)];
    const ws = await openSession();
    ws.frame(snapshot({ entries }));
    const log = await screen.findByRole('log', { name: 'Transcript' });
    await waitFor(() => expect(ledgerOf(log)).toHaveLength(2));
    const text = log.textContent ?? '';
    const order = ['Worked', "Review didn't pass its checks", 'Worked', 'Review ready', 'All done.'].reduce<number[]>((acc, s) => [...acc, text.indexOf(s, (acc.at(-1) ?? -1) + 1)], []);
    expect(order.every((n) => n >= 0)).toBe(true);
    const [one, two] = ledgerOf(log);
    expect(one!.querySelector('[data-detail]')).toHaveAttribute('title', expect.stringMatching(/^v1, failed checks/));
    expect(two!.querySelector('[data-detail]')).toHaveAttribute('title', 'v2, passed checks, after 1 failed try');
    expect(two).not.toHaveTextContent(/revision|Version/);
    expect(screen.queryByRole('region', { name: 'Artifacts' })).toBeNull();
  });

  test('a failed check opens on what the revision must fix; a passed one is only the tick on its line', async () => {
    (live['ui%3Au1'] ??= {}).artifacts = [review(1, 30, fail), review(2, 70, pass)];
    const ws = await openSession();
    ws.frame(snapshot({ entries }));
    const log = await screen.findByRole('log', { name: 'Transcript' });
    await waitFor(() => expect(ledgerOf(log)).toHaveLength(2));
    const [one, two] = ledgerOf(log);
    expect(within(one!).getByText(/Double-check failed \(1 to fix\)$/).closest('details')).toHaveAttribute('open');
    expect(within(one!).getByText('The revision must fix')).toBeInTheDocument();
    expect(within(one!).getByText('Finding 2 has no line number.')).toBeInTheDocument();
    expect(two!.querySelector('[data-mark="ok"]')).not.toBeNull();
    expect(within(two!).queryByText(/Double-check passed/)).toBeNull();
  });

  test('a failed latest version opens on what to fix even with an extension card, and a partial check counts items, not a percentage', async () => {
    const half = { ...check('cites', 0.5, ['Half the findings cite lines.']), weight: 2 };
    (live['ui%3Au1'] ??= {}).artifacts = [review(1, 30, pass), review(2, 70, { ...fail, checks: [half] })];
    const ws = await openSession();
    ws.frame(snapshot({ entries }));
    const log = await screen.findByRole('log', { name: 'Transcript' });
    await waitFor(() => expect(ledgerOf(log)).toHaveLength(2));
    const latest = ledgerOf(log)[1]!;
    expect(within(latest).getByText(/Double-check failed/).closest('details')).toHaveAttribute('open');
    expect(within(latest).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
  });

  test('while the judge runs, only running checks are listed and each one folds into Done as it finishes', async () => {
    const ws = await openSession();
    const checking = (checks: object[]) => view({ entries: entries.slice(0, 2), run: true, tools: [{ callId: 'b', name: 'submit_review', status: 'running', details: { rubric: 'r', checks } }] });
    const base = { criterion: 'c', weight: 2 };
    ws.frame(checking([{ ...base, id: 'cites', label: 'Cites lines' }, { ...base, id: 'tone', label: 'Polite tone' }, { ...base, id: 'scope', label: 'Stays in scope' }]));
    expect(await screen.findByLabelText('Double-checking 0 of 3')).toBeInTheDocument();
    const running = screen.getByRole('list', { name: 'Checks running' });
    expect(within(running).getAllByText('Checking')).toHaveLength(3);
    expect(screen.queryByText('Done')).toBeNull();
    ws.frame(checking([{ ...base, id: 'cites', label: 'Cites lines', met: 0 }, { ...base, id: 'tone', label: 'Polite tone', met: 1 }, { ...base, id: 'scope', label: 'Stays in scope' }]));
    expect(await screen.findByLabelText('Double-checking 2 of 3 (1 problem)')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Checks running' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Stays in scopeChecking']);
    const done = screen.getByText('Done').closest('summary')!;
    expect(done).toHaveTextContent('Done 2');
    expect(done).toHaveAttribute('title', '1 problem, 1 nothing found');
    expect(done.closest('details')).not.toHaveAttribute('open');
    expect(within(screen.getByRole('list', { name: 'Checks done' })).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
    expect(screen.queryByText('Waiting for the double-check')).toBeNull();
  });
});

test('the composer shows Stop while a run is in progress with an empty input', async () => {
  routes['POST /sessions/ui%3Au1/abort'] = { aborted: true };
  const ws = await openSession();
  ws.frame(snapshot());
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  ws.frame(view({ run: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(fetchMock).toHaveBeenCalledWith('sessions/ui%3Au1/abort', { method: 'POST', redirect: 'manual' });
  ws.frame(view({}));
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
});

test('typing during a run swaps Stop back to Send', async () => {
  const ws = await openSession();
  ws.frame(snapshot());
  ws.frame(view({ run: true }));
  expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
  fill(screen.getByRole('textbox', { name: 'Message' }), 'hi');
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
});

test('Stop with a message queued aborts the run and leaves the queue chip', async () => {
  routes['POST /sessions/ui%3Au1/abort'] = { aborted: true };
  const ws = await openSession();
  ws.frame(snapshot());
  ws.frame(view({ run: true }));
  ws.frame({ type: 'queued', items: [{ id: 's1', text: 'turn left' }] });
  const stop = screen.getByRole('button', { name: 'Stop' });
  expect(stop).toHaveAttribute('title', 'Stop this run; queued messages still send');
  fireEvent.click(stop);
  expect(fetchMock).toHaveBeenCalledWith('sessions/ui%3Au1/abort', { method: 'POST', redirect: 'manual' });
  expect(screen.getByText('turn left')).toBeInTheDocument();
});

test('a failed composer stop is reported', async () => {
  routes['POST /sessions/ui%3Au1/abort'] = new Fail(403, { title: 'Forbidden', detail: 'not allowed to stop this session' });
  const ws = await openSession();
  ws.frame(snapshot());
  ws.frame(view({ run: true }));
  const stop = screen.getByRole('button', { name: 'Stop' });
  fireEvent.click(stop);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('not allowed to stop this session');
  expect(alert.parentElement).toContainElement(stop);
  expect(stop).toBeEnabled();
  expect(stop).toHaveAttribute('aria-busy', 'false');
});
