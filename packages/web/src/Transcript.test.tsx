import { fireEvent, render, screen, within } from '@testing-library/react';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { expect, test, vi } from 'vitest';
import { SessionKeyContext } from './extension.ts';
import { jsonRes } from './test-harness.ts';
import { Transcript } from './Transcript.tsx';
import { emptyView, type View } from './view.ts';

const asst = { role: 'assistant', timestamp: 100, content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }] } as unknown as AssistantMessage;
const committed = { kind: 'entry', entry: { id: 'e1', kind: 'pi.message', model: [asst] } } as unknown as View['items'][number];

const pair = (callId: string, name: string, args: object, result: { text: string; ts?: number; details?: object; byTaskId?: number }) => [
  { kind: 'entry', entry: { id: `a-${callId}`, kind: 'pi.assistant', model: [{ role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id: callId, name, arguments: args }] }] } },
  { kind: 'entry', entry: { id: `b-${callId}`, kind: 'pi.tool-result', ...(result.byTaskId !== undefined && { byTaskId: result.byTaskId }), model: [{ role: 'toolResult', timestamp: result.ts ?? 2, toolCallId: callId, toolName: name, content: [{ type: 'text', text: result.text }], isError: false, ...(result.details && { details: result.details }) }] } },
] as unknown as View['items'];

test('a fold the person opened stays open when the streamed message commits', () => {
  const { rerender } = render(<Transcript view={{ ...emptyView, partial: asst }} load={() => undefined} />);
  const fold = () => screen.getByText(/Worked/).closest('details')!;
  fireEvent.click(fold().querySelector('summary')!);
  fold().open = true;
  rerender(<Transcript view={{ ...emptyView, items: [committed] }} load={() => undefined} />);
  expect(fold().open).toBe(true);
});

test('the work line reads a long step in minutes and seconds', () => {
  const items = pair('w1', 'bash', { command: 'ls' }, { text: 'ok', ts: 756_001 });
  render(<Transcript view={{ ...emptyView, items }} load={() => undefined} />);
  expect(screen.getByText(/Worked 12 min 36 s/)).toBeInTheDocument();
});

test('a subagent call nests its child conversation, fetched from the session when opened', async () => {
  const items = pair('s1', 'subagent', { task: 'look it up' }, { text: 'found it', details: { conversationId: 'child-1' } });
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(url);
    return jsonRes({ messages: [{ role: 'user', text: 'look it up' }, { role: 'assistant', text: 'child notes' }] });
  });
  render(<SessionKeyContext value="research:one"><Transcript view={{ ...emptyView, items }} load={() => undefined} /></SessionKeyContext>);
  const sub = screen.getByText('Subagent transcript').closest('details')!;
  sub.open = true;
  fireEvent(sub, new Event('toggle'));
  expect(await screen.findByText('child notes')).toBeInTheDocument();
  expect(urls).toEqual(['sessions/research%3Aone/messages?conversation=child-1&limit=200']);
  expect(within(sub).queryByText(/Showing the latest/)).toBeNull();
  vi.unstubAllGlobals();
});

test('a delivered subagent.result renders as a collapsed subagent disclosure, not a user bubble', () => {
  const items = [
    { kind: 'entry', entry: { id: 'sr1', kind: 'subagent.result', data: { conversationId: 'child-1', callKey: 't1', ok: true }, model: [{ role: 'user', content: '[Subagent child-1 finished]\nFound 3 callers in `src/a.ts`.', timestamp: 1_700_000_000_000 }] } },
    { kind: 'entry', entry: { id: 'sr2', kind: 'subagent.result', data: { conversationId: 'child-2', callKey: 't2', ok: false }, model: [{ role: 'user', content: '[Subagent child-2 failed]\nTimed out.', timestamp: 1_700_000_001_000 }] } },
  ] as unknown as View['items'];
  render(<Transcript view={{ ...emptyView, items }} load={() => undefined} />);
  expect(screen.queryByRole('article', { name: 'You' })).toBeNull();
  expect(screen.getByText('Subagent finished')).toBeInTheDocument();
  expect(screen.getByText('Subagent failed')).toBeInTheDocument();
  expect(screen.getByText(/Found 3 callers/)).toBeInTheDocument();
  expect(screen.queryByText(/\[Subagent child-1 finished\]/)).toBeNull();
});

test('reopening or refreshing a subagent transcript fetches newer child messages', async () => {
  const items = pair('s2', 'subagent', { task: 'audit callers' }, { text: 'started', details: { conversationId: 'child-2' } });
  const replies = [
    { messages: [] },
    { messages: [{ role: 'user', text: 'audit callers' }] },
    { messages: [{ role: 'user', text: 'audit callers' }, { role: 'assistant', text: 'all callers checked' }], hasMore: true },
  ];
  let fetches = 0;
  vi.stubGlobal('fetch', async () => jsonRes(replies[Math.min(fetches++, replies.length - 1)]));
  render(<SessionKeyContext value="research:two"><Transcript view={{ ...emptyView, items }} load={() => undefined} /></SessionKeyContext>);
  const sub = screen.getByText('Subagent transcript').closest('details')!;
  sub.open = true; fireEvent(sub, new Event('toggle'));
  expect(await within(sub).findByText('No messages yet.')).toBeInTheDocument();
  sub.open = false; fireEvent(sub, new Event('toggle'));
  sub.open = true; fireEvent(sub, new Event('toggle'));
  expect(await within(sub).findByText('audit callers')).toBeInTheDocument();
  fireEvent.click(within(sub).getByRole('button', { name: 'Refresh' }));
  expect(await within(sub).findByText('all callers checked')).toBeInTheDocument();
  expect(within(sub).getByText('Showing the latest 2 messages.')).toBeInTheDocument();
  expect(fetches).toBe(3);
  vi.unstubAllGlobals();
});

test('auto-approved tool calls show an Auto-approved badge, rationale tooltip, and inline rationale while leaving other steps unmarked', () => {
  const items = [
    { kind: 'entry', entry: { id: 'e1', kind: 'pi.assistant', model: [{ role: 'assistant', timestamp: 100, content: [{ type: 'toolCall', id: 'c-search', name: 'gmail_search', arguments: { query: 'promo' } }, { type: 'toolCall', id: 'c-trash', name: 'gmail_trash', arguments: { id: 'm-1' } }] }] } },
    { kind: 'entry', entry: { id: 'e2', kind: 'pi.tool-result', byTaskId: 10, model: [{ role: 'toolResult', timestamp: 110, toolCallId: 'c-search', toolName: 'gmail_search', content: [{ type: 'text', text: 'found m-1' }], isError: false }] } },
    { kind: 'entry', entry: { id: 'e3', kind: 'pi.tool-result', byTaskId: 11, model: [{ role: 'toolResult', timestamp: 120, toolCallId: 'c-trash', toolName: 'gmail_trash', content: [{ type: 'text', text: 'trashed m-1' }], isError: false }] } },
  ] as unknown as View['items'];
  render(<Transcript view={{ ...emptyView, items }} autoApproved={[{ id: '11', callId: 'c-trash', tool: 'gmail_trash', reason: '[clef/clef] User asked to trash promo email m-1.', at: 115 }]} load={() => undefined} />);
  expect(screen.getByText('1 auto-approved')).toBeInTheDocument();
  const badge = screen.getByText('Auto-approved');
  expect(badge).toHaveAttribute('title', '[clef/clef] User asked to trash promo email m-1.');
  const trashRow = badge.closest('details')!;
  expect(within(trashRow).getByText('gmail_trash')).toBeInTheDocument();
  expect(within(trashRow).getByText(/\[clef\/clef\] User asked to trash promo email m-1\./)).toBeInTheDocument();
  const searchRow = screen.getByText('gmail_search').closest('details')!;
  expect(within(searchRow).queryByText('Auto-approved')).toBeNull();
  expect(within(searchRow).queryByText(/Rationale:/)).toBeNull();
});

test('auto-approved steps recorded without callId still match via tool-result byTaskId and handle missing reasons', () => {
  const items = pair('legacy-call', 'gmail_archive', { id: 'm-9' }, { text: 'archived', ts: 120, byTaskId: 42 });
  render(<Transcript view={{ ...emptyView, items }} autoApproved={[{ id: '42', tool: 'gmail_archive', reason: null, at: 115 }]} load={() => undefined} />);
  expect(screen.getByText('Auto-approved')).toHaveAttribute('title', 'Auto-approved');
  expect(screen.queryByText(/Rationale:/)).toBeNull();
});
