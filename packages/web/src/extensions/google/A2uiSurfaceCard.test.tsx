import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { QUACK_A2UI_CATALOG_ID } from '@quack/sdk/a2ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import type { SealedArtifact } from '../../api.ts';
import { Fail, fetchMock, routes, useHarness } from '../../test-harness.ts';
import { A2uiSurfaceCard } from './A2uiSurfaceCard.tsx';

function surfaceArtifact(title: string, catalogId: string, components: object[], dataModel?: object): SealedArtifact {
  const messages: object[] = [
    { version: '1.0', createSurface: { surfaceId: 'dashboard', catalogId } },
    { version: '1.0', updateComponents: { surfaceId: 'dashboard', components } },
    ...(dataModel ? [{ version: '1.0', updateDataModel: { surfaceId: 'dashboard', path: '/', value: dataModel } }] : []),
  ];
  return {
    kind: 'a2ui.surface', version: 1, hash: 'h1', sealedAt: 1_700_000_000_000, summary: title,
    content: JSON.stringify({ title, surfaceId: 'dashboard', messages }),
  };
}

const bodyOf = (hit: unknown[] | undefined) => {
  const body = (hit?.[1] as RequestInit | undefined)?.body;
  return typeof body === 'string' ? JSON.parse(body) : null;
};

describe('A2uiSurfaceCard', () => {
  useHarness(() => ({
    'POST /apps/google/gmail/modify': { account: 'me@gmail.com', threadId: 'th-1' },
    'POST /apps/google/gmail/trash': { account: 'me@gmail.com', threadId: 'th-1', trashed: true },
    'POST /sessions/home%3Amain/invocations?agent=quack': { status: 'accepted' },
  }));

  test('renders A2UI v1.0 Tabs, template List, and triggers Gmail and Quack actions on click', async () => {
    render(<A2uiSurfaceCard artifact={surfaceArtifact('Morning Email & Calendar', basicCatalog.id, [
      { id: 'root', component: 'Column', children: ['hdr', 'tabs'] },
      { id: 'hdr', component: 'Text', text: { '@path': '/heading' }, variant: 'body' },
      { id: 'tabs', component: 'Tabs', tabs: [{ title: 'Calendar', child: 'cal_list' }, { title: 'Inbox', child: 'mail_col' }] },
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
      { id: 'arch_btn', component: 'Button', child: 'arch_lbl', action: { event: { name: 'gmail_archive', context: { account: 'me@gmail.com', threadId: 'th-1' } } } },
      { id: 'arch_lbl', component: 'Text', text: 'Archive' },
      { id: 'trash_btn', component: 'Button', child: 'trash_lbl', action: { event: { name: 'gmail_trash', context: { account: 'me@gmail.com', threadId: 'th-1' } } } },
      { id: 'trash_lbl', component: 'Text', text: 'Trash' },
      { id: 'draft_btn', component: 'Button', child: 'draft_lbl', variant: 'primary', action: { event: { name: 'ask_quack', context: { prompt: 'Draft a reply to thread th-1' } } } },
      { id: 'draft_lbl', component: 'Text', text: 'Draft reply' },
    ], { heading: '## Thursday, Dec 10', events: [{ time: '9:30 AM', title: 'Dentist' }] })} />);

    expect(await screen.findByText('Morning Email & Calendar')).toBeInTheDocument();
    expect(screen.getByText('Thursday, Dec 10')).toBeInTheDocument();
    expect(screen.getByText('9:30 AM')).toBeInTheDocument();
    expect(screen.getByText('Dentist')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Inbox' }));
    expect(screen.getByText('Flight check-in opens at 4pm')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => {
      const hit = fetchMock.mock.calls.find(([u, i]) => String(u) === 'apps/google/gmail/modify' && i?.method === 'POST');
      expect(bodyOf(hit)).toEqual({ account: 'me@gmail.com', threadId: 'th-1', removeLabels: ['INBOX'] });
    });
    expect(await screen.findByRole('status')).toHaveTextContent(/Archived/i);

    fireEvent.click(screen.getByRole('button', { name: 'Trash' }));
    await waitFor(() => {
      const hit = fetchMock.mock.calls.find(([u, i]) => String(u) === 'apps/google/gmail/trash' && i?.method === 'POST');
      expect(bodyOf(hit)).toEqual({ account: 'me@gmail.com', threadId: 'th-1' });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Draft reply' }));
    await waitFor(() => {
      const hit = fetchMock.mock.calls.find(([u, i]) => String(u).includes('sessions/home%3Amain/invocations') && i?.method === 'POST');
      expect(bodyOf(hit)?.input).toBe('Draft a reply to thread th-1');
    });
  });

  test('renders rich Quack dashboard components (StatTile, Callout, EventRow, EmailRow ActionMenu, DisclosureCard) with 2-step Trash confirm', async () => {
    render(<A2uiSurfaceCard bare artifact={surfaceArtifact('Daily Briefing', QUACK_A2UI_CATALOG_ID, [
      { id: 'root', component: 'Column', children: ['stats', 'callout', 'tabs'] },
      { id: 'stats', component: 'Grid', columns: 4, children: ['s1', 's2'] },
      { id: 's1', component: 'StatTile', label: 'Today', value: '1', detail: '6:00 PM Birth class', tone: 'accent' },
      { id: 's2', component: 'StatTile', label: 'Conflicts', value: '1', detail: 'Dec 8 vs Dec 9', tone: 'warning' },
      { id: 'callout', component: 'Callout', title: 'Schedule mismatch', body: 'Email says Tue Dec 8; calendar shows Wed Dec 9.', tone: 'warning' },
      { id: 'tabs', component: 'Tabs', tabs: [{ title: 'Agenda (1)', child: 'ev1' }, { title: 'Inbox (2)', child: 'inbox_col' }] },
      { id: 'ev1', component: 'EventRow', day: 'Today', time: '6:00–9:00 PM', title: 'Birth class 1', location: 'South Shore Health', badge: 'Conflict', tone: 'warning' },
      { id: 'inbox_col', component: 'Column', children: ['em1', 'em2', 'det1'] },
      { id: 'em1', component: 'EmailRow', sender: 'Mara Callahan', subject: 'Childbirth Preparation Class Link', summary: 'WebEx details for Dec 15.', account: 'me@gmail.com', threadId: 'th-1', badge: 'Class link', tone: 'info', replyPrompt: 'Draft a reply to Mara about Dec 15' },
      { id: 'em2', component: 'EmailRow', sender: 'GitHub', subject: 'CI failed on quack', account: 'me@gmail.com', threadId: 'th-2' },
      { id: 'det1', component: 'Details', summary: 'Skipped 5 newsletters', child: 'det_txt' },
      { id: 'det_txt', component: 'Text', text: 'Medium, Chewy, Staples', variant: 'caption' },
    ])} />);

    expect(await screen.findByText('Schedule mismatch')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
    expect(screen.getByText('6:00 PM Birth class')).toBeInTheDocument();
    expect(screen.getByText('South Shore Health')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Inbox (2)' }));
    expect(screen.getByText('Mara Callahan')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Draft reply' })).toBeInTheDocument();
    expect(screen.getByText('Skipped 5 newsletters')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Childbirth Preparation Class Link' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));
    expect(await screen.findByText('Archived')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for CI failed on quack' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Trash' }));
    expect(fetchMock.mock.calls.some(([u]) => String(u) === 'apps/google/gmail/trash')).toBe(false);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm trash' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === 'apps/google/gmail/trash')).toBe(true));
    expect(await screen.findByText('Trashed')).toBeInTheDocument();
  });

  test('clamps verbose Callout prose behind a More/Less toggle and maps CheckBox/TextField to Mallard primitives', async () => {
    render(<A2uiSurfaceCard bare artifact={surfaceArtifact('Clamped Callout', QUACK_A2UI_CATALOG_ID, [
      { id: 'root', component: 'Column', children: ['c1', 'chk', 'txt'] },
      {
        id: 'c1',
        component: 'Callout',
        title: 'Multiple urgent updates',
        body: 'Insurance claim expires Friday. Crib delivery arrives tomorrow morning between 8 and 10 AM.',
        tone: 'danger',
      },
      { id: 'chk', component: 'CheckBox', label: 'Include snoozed', value: true },
      { id: 'txt', component: 'TextField', label: 'Quick note', value: 'Call back' },
    ])} />);

    const more = await screen.findByRole('button', { name: 'More' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(screen.getByRole('button', { name: 'Less' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('switch', { name: 'Include snoozed' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('Quick note')).toHaveValue('Call back');
  });

  test('honours EmailRow actions allowlist, renders standalone Badge and open Details, and shows a single inline error on failure', async () => {
    routes['POST /apps/google/gmail/modify'] = new Fail(503, { detail: 'Gmail temporarily unavailable' });
    render(<A2uiSurfaceCard artifact={surfaceArtifact('Scoped Actions', QUACK_A2UI_CATALOG_ID, [
      { id: 'root', component: 'Column', children: ['pill', 'em', 'det'] },
      { id: 'pill', component: 'Badge', text: 'Priority', tone: 'merged' },
      { id: 'em', component: 'EmailRow', sender: 'Billing', subject: 'Invoice ready', account: 'me@gmail.com', threadId: 'th-9', actions: ['archive'] },
      { id: 'det', component: 'Details', summary: 'Open notes', open: true, child: 'det_body' },
      { id: 'det_body', component: 'Text', text: 'Already expanded details', variant: 'caption' },
    ])} />);

    expect(await screen.findByText('Priority')).toBeInTheDocument();
    expect(screen.getByText('Already expanded details')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Invoice ready' }));
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Mark read' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Trash' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent('Gmail temporarily unavailable');
  });

  test('shows failed email trash errors inside EmailTrashDialog and clears them on cancel', async () => {
    routes['POST /apps/google/gmail/trash'] = new Fail(503, { detail: 'Trash service offline' });
    render(<A2uiSurfaceCard bare artifact={surfaceArtifact('Trash Error', QUACK_A2UI_CATALOG_ID, [
      { id: 'root', component: 'EmailRow', sender: 'Alerts', subject: 'Disk warning', account: 'me@gmail.com', threadId: 'th-7' },
    ])} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Disk warning' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Trash' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm trash' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Trash service offline');
    expect(screen.getAllByRole('alert')).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('rejects unsupported button actions without starting a session', async () => {
    render(<A2uiSurfaceCard artifact={surfaceArtifact('Action guard', basicCatalog.id, [
      { id: 'root', component: 'Button', child: 'lbl', action: { event: { name: 'rogue_action', context: { sessionKey: 'other:1' } } } },
      { id: 'lbl', component: 'Text', text: 'Run rogue' },
    ])} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run rogue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unsupported A2UI action "rogue_action"/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('falls back calmly when artifact content is malformed', () => {
    render(<A2uiSurfaceCard artifact={{ kind: 'a2ui.surface', version: 1, hash: 'h1', sealedAt: 1, content: '{not-valid-json' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not render A2UI surface/i);
  });
});
