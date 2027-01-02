import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { Markdown } from './Markdown.tsx';
import { cleanTrackingUrl, cleanTrackingUrlsInText, composeDraft, countLines, formatUrlChipLabel, parseStandaloneUrl } from './paste.ts';
import { Composer } from './SessionComposer.tsx';

afterEach(() => vi.restoreAllMocks());

function pasteText(el: HTMLElement, text: string) {
  fireEvent.paste(el, {
    clipboardData: {
      files: [],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  });
}

test('cleanTrackingUrl strips universal and host-specific tracking params while preserving meaningful params', () => {
  expect(cleanTrackingUrl('https://example.com/post?id=42&utm_source=newsletter&utm_campaign=fall&fbclid=abc')).toEqual({
    url: 'https://example.com/post?id=42',
    stripped: 3,
  });
  expect(cleanTrackingUrl('https://youtu.be/dQw4w9WgXcQ?si=track123&t=45')).toEqual({
    url: 'https://youtu.be/dQw4w9WgXcQ?t=45',
    stripped: 1,
  });
  expect(cleanTrackingUrl('https://x.com/user/status/123?s=20&t=xyz')).toEqual({
    url: 'https://x.com/user/status/123',
    stripped: 2,
  });
  // Generic `si` on unrelated host is preserved.
  expect(cleanTrackingUrl('https://docs.example.com/search?si=keep&q=test')).toEqual({
    url: 'https://docs.example.com/search?si=keep&q=test',
    stripped: 0,
  });
  expect(cleanTrackingUrlsInText('Check https://shop.example/item?utm_medium=email&color=blue.')).toBe(
    'Check https://shop.example/item?color=blue.',
  );
  // Quoted URLs and JSON snippets keep quotes intact; clean URLs are never needlessly rewritten.
  expect(cleanTrackingUrlsInText('see "https://example.com/x" end')).toBe('see "https://example.com/x" end');
  expect(cleanTrackingUrlsInText('{"url": "https://example.com/x?utm_source=n", "ok": true}')).toBe(
    '{"url": "https://example.com/x", "ok": true}',
  );
  expect(cleanTrackingUrlsInText("see 'https://example.com/y?fbclid=1' and `https://example.com`")).toBe(
    "see 'https://example.com/y' and `https://example.com`",
  );
  expect(countLines('a\nb\n')).toBe(2);
  expect(formatUrlChipLabel('https://www.github.com/fagerbergj/quack/pull/2714')).toBe('github.com/fagerbergj/quack/pull/2714');
  expect(parseStandaloneUrl('see https://example.com')).toBeUndefined();
  expect(composeDraft('Look at this', [{ id: '1', url: 'https://example.com/a', label: 'example.com/a', stripped: 1 }], [{ id: '2', text: 'line1\nline2\n', lines: 2 }])).toBe(
    'Look at this\n\nline1\nline2\n\nhttps://example.com/a',
  );
});

test('Composer splices short pasted text with tracking URLs cleaned at the caret and drops empty edited blocks', async () => {
  const send = vi.fn(async () => true);
  render(<Composer sessionKey="ui:test" state="open" busy={false} send={send} queued={[]} unqueue={vi.fn()} unqueueAll={vi.fn()} onStop={vi.fn(async () => undefined)} />);

  const textarea = screen.getByLabelText('Message') as HTMLTextAreaElement;
  await userEvent.type(textarea, 'Look:  done');
  textarea.setSelectionRange(6, 6);
  pasteText(textarea, 'see "https://example.com/p?utm_source=x&id=7"');
  expect(textarea).toHaveValue('Look: see "https://example.com/p?id=7" done');

  // Trailing newline on a 6-line paste still counts as 6 lines, and clearing the block prunes it on collapse.
  pasteText(textarea, '1\n2\n3\n4\n5\n6\n');
  const chip = screen.getByRole('button', { name: '[6 lines pasted]' });
  await userEvent.click(chip);
  const editor = screen.getByLabelText('Pasted text [6 lines pasted]');
  fireEvent.change(editor, { target: { value: '   ' } });
  await userEvent.click(screen.getByRole('button', { name: 'Collapse (Ctrl+X)' }));
  expect(screen.queryByRole('button', { name: /pasted\]/ })).not.toBeInTheDocument();
});

test('Composer turns pasted links into cleaned link chips and sends the stripped URL', async () => {
  const send = vi.fn(async () => true);
  render(<Composer sessionKey="ui:test" state="open" busy={false} send={send} queued={[]} unqueue={vi.fn()} unqueueAll={vi.fn()} onStop={vi.fn(async () => undefined)} />);

  const textarea = screen.getByLabelText('Message');
  pasteText(textarea, 'https://www.example.com/article?utm_source=x&fbclid=99&page=2');

  const chip = screen.getByRole('link', { name: 'example.com/article?page=2' });
  expect(chip).toHaveAttribute('href', 'https://www.example.com/article?page=2');
  expect(screen.getByText('cleaned')).toBeInTheDocument();
  expect(textarea).toHaveValue('');

  await userEvent.type(textarea, 'Summarize this');
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));

  expect(send).toHaveBeenCalledWith('Summarize this\n\nhttps://www.example.com/article?page=2', undefined, []);
  expect(screen.queryByRole('link', { name: 'example.com/article?page=2' })).not.toBeInTheDocument();
});

test('Composer collapses large text pastes into [x lines pasted], expands/collapses on Ctrl+X or click, and preserves Ctrl+X cut when text is selected', async () => {
  const send = vi.fn(async () => true);
  render(<Composer sessionKey="ui:test" state="open" busy={false} send={send} queued={[]} unqueue={vi.fn()} unqueueAll={vi.fn()} onStop={vi.fn(async () => undefined)} />);

  const textarea = screen.getByLabelText('Message') as HTMLTextAreaElement;
  const big = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6'].join('\n');
  pasteText(textarea, big);

  const chipBtn = screen.getByRole('button', { name: '[6 lines pasted]' });
  expect(chipBtn).toHaveAttribute('aria-expanded', 'false');
  expect(textarea).toHaveValue('');

  // Ctrl+X with no selection expands the pasted block.
  textarea.focus();
  fireEvent.keyDown(textarea, { key: 'x', ctrlKey: true });
  expect(chipBtn).toHaveAttribute('aria-expanded', 'true');
  const editor = screen.getByLabelText('Pasted text [6 lines pasted]');
  expect(editor).toHaveValue(big);

  // Editing the expanded block updates its content and line count.
  fireEvent.change(editor, { target: { value: `${big}\nline 7` } });
  expect(screen.getByRole('button', { name: '[7 lines pasted]' })).toHaveAttribute('aria-expanded', 'true');

  // Ctrl+X with no selection collapses it again.
  fireEvent.keyDown(textarea, { key: 'x', ctrlKey: true });
  expect(screen.queryByLabelText('Pasted text [7 lines pasted]')).not.toBeInTheDocument();

  // Ctrl+X WITH text selected in the textarea does NOT hijack OS cut / expand the paste.
  await userEvent.type(textarea, 'hello');
  textarea.setSelectionRange(0, 5);
  fireEvent.keyDown(textarea, { key: 'x', ctrlKey: true });
  expect(screen.queryByLabelText('Pasted text [7 lines pasted]')).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(send).toHaveBeenCalledWith(`hello\n\n${big}\nline 7`, undefined, []);
});

test('Markdown renders bare HTTP(S) autolinks as cleaned link chips while preserving labeled links', () => {
  render(<Markdown text={'See https://www.example.com/docs/guide?utm_source=x and [Custom Label](https://example.com/other)'} />);
  const bare = screen.getByRole('link', { name: 'example.com/docs/guide' });
  expect(bare).toHaveAttribute('href', 'https://www.example.com/docs/guide');
  expect(bare).toHaveClass('link-chip');
  const labeled = screen.getByRole('link', { name: 'Custom Label' });
  expect(labeled).toHaveAttribute('href', 'https://example.com/other');
  expect(labeled).not.toHaveClass('link-chip');
});
