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

  test('starts QR pairing and renders paired status with sync and disconnect', async () => {
    let state: 'unpaired' | 'pairing' | 'connected' = 'unpaired';
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const m = init?.method ?? 'GET';
      if (url.endsWith('apps/messages/pair/start') && m === 'POST') {
        state = 'pairing';
        return okJson({ configured: true, missingEnv: [], state, qrPngDataUrl: 'data:image/png;base64,abc' });
      }
      if (url.endsWith('apps/messages/pair/cancel') && m === 'POST') {
        state = 'unpaired';
        return okJson({ configured: true, missingEnv: [], state });
      }
      return okJson({
        configured: true,
        missingEnv: [],
        state,
        ...(state === 'pairing' && { qrPngDataUrl: 'data:image/png;base64,abc' }),
        conversationCount: 12,
        messageCount: 240,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<Messages />);
    expect(await screen.findByText('No phone paired yet.')).toBeInTheDocument();
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await userEvent.click(screen.getByRole('button', { name: 'Pair Android phone' }));
    expect(await screen.findByAltText('Google Messages pairing QR code')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Copy pairing link' }));
    expect(writeText).toHaveBeenCalledWith(location.href);
    expect(screen.getByRole('button', { name: 'Link copied' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Link copied' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not copy the pairing link.');

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('No phone paired yet.')).toBeInTheDocument();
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
    expect(await screen.findByText('No phone paired yet.')).toBeInTheDocument();
    expect(calls).toContain('POST apps/messages/sync');
  });

  test('renders error state with Retry and hides Pair button when sidecar is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(() => okJson({ configured: true, missingEnv: [], state: 'error', error: 'fetch failed' })));
    render(<Messages />);
    expect(await screen.findByText('Could not reach the Google Messages sidecar.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('fetch failed');
    expect(screen.queryByRole('button', { name: 'Pair Android phone' })).toBeNull();
    expect(screen.queryByText('No phone paired yet.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
