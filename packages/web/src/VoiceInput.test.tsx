import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { encodeWav16kMono } from './audio.ts';
import { Fail, FakeSocket, fetchMock, routes, snapshot, stubProp, useHarness } from './test-harness.ts';

const MODELS_WITH_VOICE = { models: [{ name: 'local/flash', contextWindow: 131072 }], defaultModel: 'local/flash', transcription: true };
const MODELS_NO_VOICE = { models: [{ name: 'local/flash', contextWindow: 131072 }], defaultModel: 'local/flash' };

useHarness(() => ({
  'GET /sessions': { sessions: [] },
  'GET /agents': { agents: [] },
  'GET /asks': { asks: [] },
  'GET /models': MODELS_WITH_VOICE,
  'GET /sessions/ui%3Au1': { key: 'ui:u1', resolvedModel: 'local/flash' },
}));

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

class FakeRecorder {
  static last: FakeRecorder | null = null;
  static isTypeSupported = () => false;
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/wav';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  stream: MediaStream;
  chunk: Blob;

  constructor(stream: MediaStream, opts?: MediaRecorderOptions) {
    this.stream = stream;
    if (opts?.mimeType) this.mimeType = opts.mimeType;
    this.chunk = encodeWav16kMono(new Float32Array([0.1, -0.1, 0.2, -0.2]), 16_000);
    FakeRecorder.last = this;
  }

  start() {
    this.state = 'recording';
  }

  stop() {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    this.ondataavailable?.({ data: this.chunk });
    this.onstop?.();
  }
}

function stubMedia(opts: { error?: Error; chunk?: Blob } = {}) {
  const stopTrack = vi.fn();
  const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
  const getUserMedia = opts.error
    ? vi.fn(async () => { throw opts.error; })
    : vi.fn(async () => stream);
  restores.push(stubProp(navigator, 'mediaDevices', { getUserMedia }));
  vi.stubGlobal('MediaRecorder', class extends FakeRecorder {
    constructor(s: MediaStream, o?: MediaRecorderOptions) {
      super(s, o);
      if (opts.chunk) this.chunk = opts.chunk;
    }
  });
  return { getUserMedia, stopTrack };
}

function openSession() {
  location.hash = '#/s/ui%3Au1';
  const rendered = render(<App />);
  const ws = FakeSocket.all[0]!;
  ws.open();
  ws.frame(snapshot());
  return { ...rendered, ws, box: screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement };
}

test('voice button is hidden when transcription is unavailable or MediaRecorder is missing', async () => {
  routes['GET /models'] = MODELS_NO_VOICE;
  stubMedia();
  openSession();
  await screen.findByRole('combobox', { name: 'Model:' });
  expect(screen.queryByRole('button', { name: 'Voice input' })).toBeNull();
});

test('voice button is hidden when browser lacks MediaRecorder even if server advertises transcription', async () => {
  vi.stubGlobal('MediaRecorder', undefined);
  openSession();
  await screen.findByRole('combobox', { name: 'Model:' });
  expect(screen.queryByRole('button', { name: 'Voice input' })).toBeNull();
});

test('SessionComposer records, transcribes, inserts into empty draft and appends with space to existing draft', async () => {
  const { stopTrack } = stubMedia();
  routes['POST /transcribe'] = { text: 'check the build logs' };
  const { box } = openSession();

  const mic = await screen.findByRole('button', { name: 'Voice input' });
  await userEvent.click(mic);

  expect(screen.getByRole('status', { name: 'Voice input status' })).toHaveTextContent(/Recording/);
  const stopBtn = screen.getByRole('button', { name: 'Stop recording and transcribe' });
  await userEvent.click(stopBtn);

  await waitFor(() => expect(box).toHaveValue('check the build logs'));
  expect(document.activeElement).toBe(box);
  expect(stopTrack).toHaveBeenCalledOnce();
  const postCall = fetchMock.mock.calls.find(([u, i]) => u === 'transcribe' && i?.method === 'POST');
  expect(postCall).toBeTruthy();

  // Second dictation appends with a single space separator.
  routes['POST /transcribe'] = { text: 'and summarize failures' };
  await userEvent.click(screen.getByRole('button', { name: 'Voice input' }));
  await userEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));
  await waitFor(() => expect(box).toHaveValue('check the build logs and summarize failures'));
});

test('Home composer supports voice input and appends into #ask', async () => {
  const { stopTrack } = stubMedia();
  routes['POST /transcribe'] = { text: 'deploy the release' };
  render(<App />);
  const box = (await screen.findByRole('textbox', { name: 'What do you need?' })) as HTMLTextAreaElement;
  await userEvent.type(box, 'Please');

  const mic = await screen.findByRole('button', { name: 'Voice input' });
  await userEvent.click(mic);
  await userEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));

  await waitFor(() => expect(box).toHaveValue('Please deploy the release'));
  expect(document.activeElement).toBe(box);
  expect(stopTrack).toHaveBeenCalledOnce();
});

test('cancel via button or Escape stops mic tracks without calling /transcribe', async () => {
  const { stopTrack } = stubMedia();
  routes['POST /transcribe'] = { text: 'should never be called' };
  openSession();

  // Cancel via button.
  await userEvent.click(await screen.findByRole('button', { name: 'Voice input' }));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel recording' }));
  expect(stopTrack).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Cancel recording' })).toBeNull();
  expect(fetchMock.mock.calls.some(([u]) => u === 'transcribe')).toBe(false);

  // Cancel via Escape key.
  await userEvent.click(screen.getByRole('button', { name: 'Voice input' }));
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel recording' })).toBeNull());
  expect(stopTrack).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls.some(([u]) => u === 'transcribe')).toBe(false);
});

test('empty transcript shows quiet notice without altering existing draft', async () => {
  stubMedia();
  routes['POST /transcribe'] = { text: '   ' };
  const { box } = openSession();
  await userEvent.type(box, 'keep me');

  await userEvent.click(await screen.findByRole('button', { name: 'Voice input' }));
  await userEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));

  expect(await screen.findByRole('status', { name: 'Voice input status' })).toHaveTextContent('No speech detected.');
  expect(box).toHaveValue('keep me');
});

test('permission denied and server errors render alerts', async () => {
  const denied = new DOMException('Permission denied', 'NotAllowedError');
  stubMedia({ error: denied });
  openSession();

  await userEvent.click(await screen.findByRole('button', { name: 'Voice input' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/microphone access was denied/i);

  // Now allow mic, fail transcription with 502.
  stubMedia();
  routes['POST /transcribe'] = new Fail(502, { detail: 'speech-to-text upstream returned 503' });
  await userEvent.click(screen.getByRole('button', { name: 'Voice input' }));
  await userEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/speech-to-text upstream returned 503/i);
});

test('unmounting mid-recording stops active mic tracks cleanly', async () => {
  const { stopTrack } = stubMedia();
  const { unmount } = openSession();
  await userEvent.click(await screen.findByRole('button', { name: 'Voice input' }));
  expect(screen.getByRole('status', { name: 'Voice input status' })).toHaveTextContent(/Recording/);
  act(() => { unmount(); });
  expect(stopTrack).toHaveBeenCalledOnce();
});

test('cancelling an in-flight transcription aborts the request and discards any late result', async () => {
  stubMedia();
  let capturedSignal: AbortSignal | undefined;
  let resolveSlow!: (res: Response) => void;
  const origImpl = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === 'transcribe' && init?.method === 'POST') {
      capturedSignal = init.signal ?? undefined;
      return new Promise<Response>((resolve) => { resolveSlow = resolve; });
    }
    return origImpl(url, init);
  });

  const { box } = openSession();
  await userEvent.click(await screen.findByRole('button', { name: 'Voice input' }));
  await userEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));

  expect(await screen.findByRole('status', { name: 'Voice input status' })).toHaveTextContent(/Transcribing/);
  await userEvent.click(screen.getByRole('button', { name: 'Cancel transcription' }));
  expect(capturedSignal?.aborted).toBe(true);
  expect(screen.queryByRole('status', { name: 'Voice input status' })).toBeNull();

  // Even if the promise resolves late, the draft remains untouched.
  await act(async () => {
    resolveSlow(new Response(JSON.stringify({ text: 'late result' }), { status: 200, headers: { 'content-type': 'application/json' } }));
  });
  expect(box).toHaveValue('');
});

test('Mic swaps to Send when text is entered and back when cleared in SessionComposer and Home', async () => {
  stubMedia();
  const { box, unmount } = openSession();
  // Empty with voice available: only Mic, no Send button.
  expect(await screen.findByRole('button', { name: 'Voice input' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();

  await userEvent.type(box, 'hello');
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  // Secondary ghost mic stays desktop-only (`hidden sm:grid`) so narrow viewports never crowd.
  expect(screen.getByRole('button', { name: 'Voice input' }).className).toContain('hidden');
  expect(screen.getByRole('button', { name: 'Voice input' }).className).toContain('sm:grid');

  // While recording with text in the draft, active voice button replaces Send.
  await userEvent.click(screen.getByRole('button', { name: 'Voice input' }));
  expect(screen.getByRole('button', { name: 'Stop recording and transcribe' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel recording' }));

  await userEvent.clear(box);
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Voice input' }).className).not.toContain('hidden');

  unmount();
  location.hash = '#/';
  render(<App />);
  const ask = await screen.findByRole('textbox', { name: 'What do you need?' });
  expect(await screen.findByRole('button', { name: 'Voice input' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  await userEvent.type(ask, 'check');
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
});
