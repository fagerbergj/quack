import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { More } from '../../More.tsx';
import { remarkable } from './index.ts';
import { Remarkable } from './Remarkable.tsx';

const nb = (id: string, name: string, state: string, over: object = {}) => ({ id, name, folder: false, modified: '2026-10-01T12:00:00Z', state, ...over });
const TREE = [
  nb('a', 'Campaign Notes', 'changed'),
  nb('b', 'Fresh pad', 'new'),
  nb('c', 'Broken pad', 'failed', { error: 'distributor answered 500' }),
  nb('d', 'Old pad', 'current'),
  { id: 'f', name: 'Personal', folder: true, modified: '', children: [nb('e', 'Dice log', 'changed'), { id: 'g', name: 'DND', folder: true, modified: '', children: [nb('h', 'Maps', 'new')] }] },
];

const calls: Array<[string, RequestInit | undefined]> = [];
beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return new Response(JSON.stringify(init?.method === 'POST' ? { batch: 'x' } : { tree: TREE }), { status: 200 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

test('each notebook shows its ingest state, complete header counts, and only changed ones start selected', async () => {
  render(<Remarkable rows={undefined} />);
  expect(await screen.findByText('1 failed · 2 changed · 2 new')).toBeInTheDocument();
  for (const [name, label] of [['Campaign Notes', 'Changed'], ['Fresh pad', 'New'], ['Broken pad', 'Ingest failed']]) {
    expect(within(screen.getByLabelText(`Select ${name}`).closest('li')!).getByText(label)).toBeInTheDocument();
  }
  expect(within(screen.getByLabelText('Select Old pad').closest('li')!).queryByText('Up to date')).toBeNull();
  expect(screen.getByLabelText('Select Campaign Notes')).toBeChecked();
  expect(screen.getByLabelText('Select Fresh pad')).not.toBeChecked();
  expect(screen.getByText('2 selected')).toBeInTheDocument();
});

test('a failed notebook shows its error inline with a direct Retry button', async () => {
  const user = userEvent.setup();
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Broken pad');
  const row = screen.getByLabelText('Select Broken pad').closest('li')!;
  expect(row.querySelector('details')).toBeNull();
  expect(within(row).getByText('distributor answered 500')).toBeInTheDocument();

  const retryBtn = within(row).getByRole('button', { name: 'Retry Broken pad' });
  await user.click(retryBtn);
  const post = calls.find(([, i]) => i?.method === 'POST')!;
  expect(post[0]).toBe('apps/remarkable/ingest');
  expect(JSON.parse(post[1]!.body as string)).toEqual({ ids: ['c'] });
  // Unrelated pre-selected changed notebooks remain selected after retrying a single failed notebook.
  expect(screen.getByText('2 selected')).toBeInTheDocument();
});

test('FolderRow rolls up recursive failed, changed, and ingesting counts and header shows all active states', async () => {
  const nestedTree = [
    {
      id: 'work',
      name: 'Work',
      folder: true,
      modified: '',
      children: [
        nb('w1', 'Standup', 'changed'),
        {
          id: 'projects',
          name: 'Projects',
          folder: true,
          modified: '',
          children: [
            nb('p1', 'Spec', 'failed', { error: 'timeout' }),
            nb('p2', 'Roadmap', 'ingesting'),
          ],
        },
      ],
    },
    {
      id: 'archive',
      name: 'Archive',
      folder: true,
      modified: '',
      children: [nb('a1', 'Old', 'current'), nb('a2', 'Unread', 'new')],
    },
  ];
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ tree: nestedTree }), { status: 200 })));
  render(<Remarkable rows={undefined} />);
  expect(await screen.findByText('1 failed · 1 changed · 1 ingesting · 1 new')).toBeInTheDocument();

  const workBtn = screen.getByRole('button', { name: /Work/ });
  expect(within(workBtn).getByText('1 failed')).toBeInTheDocument();
  expect(within(workBtn).getByText('1 changed')).toBeInTheDocument();
  expect(within(workBtn).getByText('1 ingesting')).toBeInTheDocument();

  const archiveBtn = screen.getByRole('button', { name: /Archive/ });
  expect(within(archiveBtn).queryByText(/failed|changed|ingesting/)).toBeNull();
});

test('breadcrumbs, transcript links, and retry controls meet minimum target sizing', async () => {
  const user = userEvent.setup();
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');
  for (const link of screen.getAllByRole('link', { name: /View (?:transcript|session)/ })) {
    expect(link.className).toContain('min-h-8');
  }
  await user.click(screen.getByRole('button', { name: /Personal/ }));
  const rootCrumb = within(screen.getByRole('navigation', { name: 'Folder' })).getByRole('button', { name: 'My files' });
  expect(rootCrumb.className).toContain('min-h-8');
});

test('folders navigate by breadcrumb chips and selection survives the move', async () => {
  render(<Remarkable rows={undefined} />);
  await userEvent.click(await screen.findByRole('button', { name: /Personal/ }));
  const crumbs = screen.getByRole('navigation', { name: 'Folder' });
  expect(within(crumbs).getByText('Personal')).toHaveAttribute('aria-current', 'page');
  expect(screen.getByLabelText('Select Dice log')).toBeChecked();
  await userEvent.click(screen.getByRole('button', { name: /DND/ }));
  await userEvent.click(screen.getByLabelText('Select Maps'));
  await userEvent.click(within(screen.getByRole('navigation', { name: 'Folder' })).getByRole('button', { name: 'My files' }));
  expect(screen.getByText('3 selected')).toBeInTheDocument();
});

test('Ingest sends the selected ids, then clears the selection', async () => {
  render(<Remarkable rows={undefined} />);
  await userEvent.click(await screen.findByLabelText('Select Broken pad'));
  await userEvent.click(screen.getByRole('button', { name: 'Ingest 3 notebooks' }));
  const post = calls.find(([, i]) => i?.method === 'POST')!;
  expect(post[0]).toBe('apps/remarkable/ingest');
  expect(JSON.parse(post[1]!.body as string).ids.sort()).toEqual(['a', 'c', 'e']);
  await vi.waitFor(() => expect(screen.queryByText(/selected/)).toBeNull());
  expect(screen.queryByRole('button', { name: /^Ingest/ })).toBeNull();
});

test('More lists every app as a row and the reMarkable row says how many changed', async () => {
  render(<More />);
  expect(screen.queryByRole('link', { name: /Sleeper/ })).toBeNull(); // it is in the default bottom bar
  expect(screen.getByRole('link', { name: /reMarkable/ })).toBeInTheDocument();
  expect(await within(screen.getByRole('link', { name: /reMarkable/ })).findByText('2 changed')).toBeInTheDocument();
});

test('ingested notebooks link to their session while new notebooks do not', async () => {
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');
  const links = screen.getAllByRole('link', { name: /View (?:transcript|session)/ });
  expect(links.map((l) => l.getAttribute('href'))).toEqual([
    '#/s/remarkable%3Aa',
    '#/s/remarkable%3Ac',
    '#/s/remarkable%3Ad',
  ]);
});

test('status reports failed or new notebooks instead of saying everything is up to date', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ tree: [nb('c', 'Broken pad', 'failed'), nb('b', 'Fresh pad', 'new')] }), { status: 200 })));
  render(<Remarkable rows={undefined} />);
  expect(await screen.findByText('1 failed · 1 new')).toBeInTheDocument();
  expect(screen.queryByText('Everything is up to date')).toBeNull();
  const row = screen.getByLabelText('Select Broken pad').closest('li')!;
  expect(within(row).getByText('Ingest failed.')).toBeInTheDocument();
  expect(within(row).getByRole('button', { name: 'Retry Broken pad' })).toBeInTheDocument();
});

test('remarkable.transcript artifact renders readable document pages instead of raw JSON', () => {
  const content = JSON.stringify({
    kind: 'remarkable.transcript',
    document: { id: 'nb-1', name: 'Rack Plan', version: 'v1' },
    topic: 'Home Networking',
    pages: [
      { page: 1, text: '## Switches\nUse SG3218XP-M2.' },
      { page: 2, text: 'Label every patch port.' },
    ],
  });
  const card = remarkable.card?.({ kind: 'remarkable.transcript', version: 1, hash: 'h', content, sealedAt: 1 });
  expect(card).toBeTruthy();
  render(<>{card}</>);
  expect(screen.getByRole('heading', { name: 'Rack Plan' })).toBeInTheDocument();
  expect(screen.getByText('Home Networking')).toBeInTheDocument();
  expect(screen.getByText('Page 1')).toBeInTheDocument();
  expect(screen.getByText('Page 2')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Switches' })).toBeInTheDocument();
  expect(screen.getByText('Label every patch port.')).toBeInTheDocument();
});
