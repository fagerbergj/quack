import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Messages } from './Messages.tsx';

const okJson = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));

afterEach(() => vi.restoreAllMocks());

describe('Messages extension page', () => {
  test('renders setup instructions when sidecar env is missing', async () => {
    vi.stubGlobal('fetch', vi.fn(() => okJson({ configured: false, missingEnv: ['GMESSAGES_URL'] })));
    render(<Messages />);
    expect(await screen.findByText('Google Messages sidecar required')).toBeInTheDocument();
    expect(screen.getByText('GMESSAGES_URL')).toBeInTheDocument();
  });

  test('submits Google cookies, displays pairing emoji, and cancels cleanly', async () => {
    let state: 'unpaired' | 'pairing' | 'connected' = 'unpaired';
    const bodies: string[] = [];
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const m = init?.method ?? 'GET';
      if (url.endsWith('apps/messages/pair/start') && m === 'POST') {
        bodies.push(typeof init?.body === 'string' ? init.body : '');
        state = 'pairing';
        return okJson({ configured: true, missingEnv: [], state, pairingMode: 'google', pairingEmoji: '🦊' });
      }
      if (url.endsWith('apps/messages/pair/cancel') && m === 'POST') {
        state = 'unpaired';
        return okJson({ configured: true, missingEnv: [], state });
      }
      return okJson({
        configured: true,
        missingEnv: [],
        state,
        ...(state === 'pairing' && { pairingMode: 'google', pairingEmoji: '🦊' }),
        conversationCount: 12,
        messageCount: 240,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<Messages />);
    const input = await screen.findByRole('textbox', { name: /Google Messages cURL or Cookie header/ });
    const submit = screen.getByRole('button', { name: 'Start emoji pairing' });
    expect(submit).toBeDisabled();

    await userEvent.type(input, 'Cookie: SID=s1; OSID=o1');
    await userEvent.click(submit);
    expect(await screen.findByRole('img', { name: 'Pairing emoji 🦊' })).toBeInTheDocument();
    expect(bodies).toEqual([JSON.stringify({ cookies: 'Cookie: SID=s1; OSID=o1' })]);

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Pair with Google Account')).toBeInTheDocument();
  });

  test('shows connected stats and triggers sync and disconnect', async () => {
    let connected = true;
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      const m = init?.method ?? 'GET';
      calls.push(`${m} ${url}`);
      if (url.endsWith('apps/messages/sync') && m === 'POST') return okJson({ conversationCount: 15, messageCount: 300, status: { state: 'connected' } });
      if (url.includes('apps/messages/pair/disconnect') && m === 'POST') {
        connected = false;
        return okJson({ state: 'unpaired' });
      }
      return okJson({ configured: true, missingEnv: [], state: connected ? 'connected' : 'unpaired', phoneResponding: true, conversationCount: 15, messageCount: 300 });
    }));
    render(<Messages />);
    expect(await screen.findByText('Android paired')).toBeInTheDocument();
    expect(screen.getByText('15 conversations')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByText('Pair with Google Account')).toBeInTheDocument();
    expect(calls).toContain('POST apps/messages/sync');
  });

  test('renders error state with Retry and hides pairing form when sidecar is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(() => okJson({ configured: true, missingEnv: [], state: 'error', error: 'fetch failed' })));
    render(<Messages />);
    expect(await screen.findByText('Could not reach the Google Messages sidecar.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('fetch failed');
    expect(screen.queryByRole('button', { name: 'Start emoji pairing' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
