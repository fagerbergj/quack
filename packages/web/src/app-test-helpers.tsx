import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { App } from './App.tsx';
import { FakeSocket, fetchMock, routes, sess, stubViewport, useHarness } from './test-harness.ts';

export const PULLS = 'apps/github/events';
export const WATCH = './sessions:watch';
export const ACTIVE = 'NOT state:archived';

/** Installs the shared App test harness with empty catalog defaults. */
export function useAppHarness() {
  useHarness(() => ({ 'GET /sessions': { sessions: [] }, 'GET /agents': { agents: [] }, 'GET /workflows': { workflows: [] }, 'GET /artifacts': { artifacts: [] } }));
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const ran = (outcome = 'succeeded') => ({ lastRun: { outcome, endedAt: iso(1), failedSteps: [] } });
export const requestOf = (sock: { sent: unknown[] }, i: number) => (sock.sent.at(i) as { requestId: string }).requestId;
export const accept = (sock: FakeSocket, i = -1) => sock.frame({ type: 'accepted', requestId: requestOf(sock, i) });
export const reject = (sock: FakeSocket, error: string, i = -1) => sock.frame({ type: 'error', error, requestId: requestOf(sock, i) });

export const listed = (path: string, q?: string, token?: string) =>
  `GET /${path}?${new URLSearchParams({ pageSize: '1000', ...(q && { q }), ...(path === 'sessions' && { orderBy: 'lastActivity' }), ...(token && { pageToken: token }) })}`;

export const bodyOf = (init?: RequestInit) => (typeof init?.body === 'string' ? init.body : '');
export const sent = (method: string) =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === method).map(([url, init]) => [url, JSON.parse(bodyOf(init))]);
export const queries = (path: string) =>
  fetchMock.mock.calls.map(([u]) => new URL(String(u), 'http://x')).filter((u) => u.pathname === `/${path}`).map((u) => u.searchParams.get('q'));

export const ledgerOf = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('[data-ledger]'));

export const goTo = (hash: string) => {
  location.hash = hash;
  act(() => void dispatchEvent(new HashChangeEvent('hashchange')));
};

export const phoneAt = (hash: string) => {
  stubViewport(false);
  location.hash = hash;
};

export const mountAt = (hash: string, desktop = true) => {
  if (!desktop) stubViewport(false);
  location.hash = hash;
  return render(<App />);
};

export const fill = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

export function typeQuickly(box: HTMLElement, text: string) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (let i = 1; i <= text.length; i++) fill(box, text.slice(0, i));
    act(() => void vi.advanceTimersByTime(250));
  } finally {
    vi.useRealTimers();
  }
}

export async function openSession(key = 'ui%3Au1') {
  location.hash = `#/s/${key}`;
  render(<App />);
  const ws = FakeSocket.all[0]!;
  ws.open();
  return ws;
}

export const seedHome = () => (routes['GET /sessions'] = { sessions: [sess('home:main')] });

export async function startFromHome(text: string) {
  seedHome();
  render(<App />);
  fill(await screen.findByRole('textbox', { name: 'What do you need?' }), text);
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(FakeSocket.all[0]?.url).toMatch(/\/sessions\/home%3Amain\/ws\?agent=quack$/));
}
