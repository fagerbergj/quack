import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test } from 'vitest';
import type { SealedArtifact } from '../../api.ts';
import { fetchMock, useHarness } from '../../test-harness.ts';
import { A2uiSurfaceCard } from './A2uiSurfaceCard.tsx';

function makeSurfaceArtifact(overrides: Partial<SealedArtifact> = {}): SealedArtifact {
  const payload = {
    title: 'Morning Email & Calendar',
    surfaceId: 'dashboard',
    messages: [
      { version: '1.0', createSurface: { surfaceId: 'dashboard', catalogId: basicCatalog.id } },
      {
        version: '1.0',
        updateComponents: {
          surfaceId: 'dashboard',
          components: [
            { id: 'root', component: 'Column', children: ['hdr', 'tabs'] },
            { id: 'hdr', component: 'Text', text: { '@path': '/heading' }, variant: 'body' },
            {
              id: 'tabs',
              component: 'Tabs',
              tabs: [
                { title: 'Calendar', child: 'cal_list' },
                { title: 'Inbox', child: 'mail_col' },
              ],
            },
            { id: 'cal_list', component: 'List', children: { path: '/events', componentId: 'event_card' } },
            { id: 'event_card', component: 'Card', child: 'event_row' },
            { id: 'event_row', component: 'Row', children: ['event_time', 'event_title'] },
            { id: 'event_time', component: 'Text', text: { '@path': 'time' }, variant: 'caption' },
            { id: 'event_title', component: 'Text', text: { '@path': 'title' }, variant: 'body' },
            { id: 'mail_col', component: 'Column', children: ['mail_card'] },
            { id: 'mail_card', component: 'Card', child: 'mail_inner' },
            { id: 'mail_inner', component: 'Column', children: ['mail_subj', 'mail_btns'] },
            { id: 'mail_subj', component: 'Text', text: 'Flight check-in opens at 4pm' },
            { id: 'mail_btns', component: 'Row', children: ['arch_btn', 'trash_btn', 'draft_btn'] },
            {
              id: 'arch_btn',
              component: 'Button',
              child: 'arch_lbl',
              action: { event: { name: 'gmail_archive', context: { account: 'me@gmail.com', threadId: 'th-1' } } },
            },
            { id: 'arch_lbl', component: 'Text', text: 'Archive' },
            {
              id: 'trash_btn',
              component: 'Button',
              child: 'trash_lbl',
              action: { event: { name: 'gmail_trash', context: { account: 'me@gmail.com', threadId: 'th-1' } } },
            },
            { id: 'trash_lbl', component: 'Text', text: 'Trash' },
            {
              id: 'draft_btn',
              component: 'Button',
              child: 'draft_lbl',
              variant: 'primary',
              action: { event: { name: 'ask_quack', context: { prompt: 'Draft a reply to thread th-1' } } },
            },
            { id: 'draft_lbl', component: 'Text', text: 'Draft reply' },
          ],
        },
      },
      {
        version: '1.0',
        updateDataModel: {
          surfaceId: 'dashboard',
          path: '/',
          value: {
            heading: '## Thursday, Dec 10',
            events: [{ time: '9:30 AM', title: 'Dentist' }],
          },
        },
      },
    ],
  };
  return {
    kind: 'a2ui.surface',
    version: 1,
    hash: 'h1',
    sealedAt: 1_700_000_000_000,
    summary: payload.title,
    content: JSON.stringify(payload),
    ...overrides,
  };
}

describe('A2uiSurfaceCard', () => {
  useHarness(() => ({
    'POST /apps/google/gmail/modify': { account: 'me@gmail.com', threadId: 'th-1' },
    'POST /apps/google/gmail/trash': { account: 'me@gmail.com', threadId: 'th-1', trashed: true },
    'POST /sessions/home%3Amain/invocations?agent=quack': { status: 'accepted' },
  }));

  test('renders A2UI v1.0 Tabs, template List, and triggers Gmail and Quack actions on click', async () => {
    const user = userEvent.setup();
    render(<A2uiSurfaceCard artifact={makeSurfaceArtifact()} />);

    expect(await screen.findByText('Morning Email & Calendar')).toBeInTheDocument();
    expect(screen.getByText('Thursday, Dec 10')).toBeInTheDocument();
    expect(screen.getByText('9:30 AM')).toBeInTheDocument();
    expect(screen.getByText('Dentist')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Inbox' }));
    expect(screen.getByText('Flight check-in opens at 4pm')).toBeInTheDocument();

    const bodyOf = (hit: unknown[] | undefined) => {
      const body = (hit?.[1] as RequestInit | undefined)?.body;
      return typeof body === 'string' ? JSON.parse(body) : null;
    };

    await user.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => {
      const hit = fetchMock.mock.calls.find(([u, i]) => String(u) === 'apps/google/gmail/modify' && i?.method === 'POST');
      expect(hit).toBeDefined();
      expect(bodyOf(hit)).toEqual({ account: 'me@gmail.com', threadId: 'th-1', removeLabels: ['INBOX'] });
    });
    expect(await screen.findByRole('status')).toHaveTextContent(/Archived/i);

    await user.click(screen.getByRole('button', { name: 'Trash' }));
    await waitFor(() => {
      const hit = fetchMock.mock.calls.find(([u, i]) => String(u) === 'apps/google/gmail/trash' && i?.method === 'POST');
      expect(hit).toBeDefined();
      expect(bodyOf(hit)).toEqual({ account: 'me@gmail.com', threadId: 'th-1' });
    });

    await user.click(screen.getByRole('button', { name: 'Draft reply' }));
    await waitFor(() => {
      const hit = fetchMock.mock.calls.find(([u, i]) => String(u).includes('sessions/home%3Amain/invocations') && i?.method === 'POST');
      expect(hit).toBeDefined();
      expect(bodyOf(hit)?.input).toBe('Draft a reply to thread th-1');
    });
  });

  test('rejects unsupported button actions without starting a session', async () => {
    const user = userEvent.setup();
    const content = JSON.stringify({
      title: 'Action guard',
      surfaceId: 'dashboard',
      messages: [
        { version: '1.0', createSurface: { surfaceId: 'dashboard', catalogId: basicCatalog.id } },
        {
          version: '1.0',
          updateComponents: {
            surfaceId: 'dashboard',
            components: [
              { id: 'root', component: 'Button', child: 'lbl', action: { event: { name: 'rogue_action', context: { sessionKey: 'other:1' } } } },
              { id: 'lbl', component: 'Text', text: 'Run rogue' },
            ],
          },
        },
      ],
    });
    render(<A2uiSurfaceCard artifact={makeSurfaceArtifact({ content })} />);
    await user.click(await screen.findByRole('button', { name: 'Run rogue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unsupported A2UI action "rogue_action"/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('falls back calmly when artifact content is malformed', () => {
    render(<A2uiSurfaceCard artifact={makeSurfaceArtifact({ content: '{not-valid-json' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not render A2UI surface/i);
  });
});
