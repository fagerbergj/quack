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

  const contents = screen.getByRole('region', { name: 'Folder contents' });
  const workBtn = within(contents).getByRole('button', { name: /Work/ });
  expect(within(workBtn).getByText('1 failed')).toBeInTheDocument();
  expect(within(workBtn).getByText('1 changed')).toBeInTheDocument();
  expect(within(workBtn).getByText('1 ingesting')).toBeInTheDocument();

  const archiveBtn = within(contents).getByRole('button', { name: /Archive/ });
  expect(within(archiveBtn).queryByText(/failed|changed|ingesting/)).toBeNull();
});

test('breadcrumbs, transcript links, and retry controls meet minimum target sizing', async () => {
  const user = userEvent.setup();
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');
  for (const link of screen.getAllByRole('link', { name: /View (?:transcript|session)/ })) {
    expect(link.className).toContain('min-h-8');
  }
  await user.click(within(screen.getByRole('region', { name: 'Folder contents' })).getByRole('button', { name: /Personal/ }));
  const rootCrumb = within(screen.getByRole('navigation', { name: 'Folder' })).getByRole('button', { name: 'My files' });
  expect(rootCrumb.className).toContain('min-h-8');
});

test('folders navigate by breadcrumb chips and selection survives the move', async () => {
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');
  const contents = screen.getByRole('region', { name: 'Folder contents' });
  await userEvent.click(within(contents).getByRole('button', { name: /Personal/ }));
  const crumbs = screen.getByRole('navigation', { name: 'Folder' });
  expect(within(crumbs).getByText('Personal')).toHaveAttribute('aria-current', 'page');
  expect(screen.getByLabelText('Select Dice log')).toBeChecked();
  await userEvent.click(within(contents).getByRole('button', { name: /DND/ }));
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

test('FolderRow renders recursive tri-state checkboxes that select/deselect nested notebooks without navigating in', async () => {
  const user = userEvent.setup();
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');

  // Personal contains 1 pre-selected changed notebook (Dice log) and 1 unselected nested notebook (DND/Maps) -> indeterminate.
  const folderBox = screen.getByRole('checkbox', { name: 'Select folder Personal' }) as HTMLInputElement;
  expect(folderBox.indeterminate).toBe(true);
  expect(folderBox).toHaveAttribute('aria-checked', 'mixed');
  expect(screen.getByText('2 selected')).toBeInTheDocument();

  // Clicking the indeterminate checkbox selects every nested notebook in Personal (Dice log + Maps).
  await user.click(folderBox);
  expect(folderBox.indeterminate).toBe(false);
  expect(folderBox).toBeChecked();
  expect(screen.getByText('3 selected')).toBeInTheDocument();
  // Still at root folder (did not navigate into Personal).
  expect(screen.getByText('Campaign Notes')).toBeInTheDocument();

  // Clicking again deselects every nested notebook in Personal, leaving only root Campaign Notes selected.
  await user.click(folderBox);
  expect(folderBox.indeterminate).toBe(false);
  expect(folderBox).not.toBeChecked();
  expect(screen.getByText('1 selected')).toBeInTheDocument();
});

test('Needs attention tab surfaces failed, changed, and ingesting notebooks across all nested folders in one flat list', async () => {
  const user = userEvent.setup();
  const nested = [
    nb('a', 'Root changed', 'changed'),
    nb('b', 'Root current', 'current'),
    {
      id: 'f1',
      name: 'Work',
      folder: true,
      modified: '',
      children: [
        nb('c', 'Nested failed', 'failed', { error: 'OCR crashed' }),
        nb('d', 'Nested fresh', 'new'),
        {
          id: 'f2',
          name: 'Q4',
          folder: true,
          modified: '',
          children: [nb('e', 'Deep ingesting', 'ingesting'), nb('f', 'Deep changed', 'changed')],
        },
      ],
    },
  ];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return new Response(JSON.stringify(init?.method === 'POST' ? { batch: 'x' } : { tree: nested }), { status: 200 });
  }));

  render(<Remarkable rows={undefined} />);
  const attentionTab = await screen.findByRole('tab', { name: /Needs attention/ });
  expect(within(attentionTab).getByText('4')).toBeInTheDocument();

  await user.click(attentionTab);
  // Surfaces failed, changed, and ingesting across nested folders while hiding current and new.
  expect(screen.getByText('Nested failed')).toBeInTheDocument();
  expect(screen.getByText('Root changed')).toBeInTheDocument();
  expect(screen.getByText('Deep changed')).toBeInTheDocument();
  expect(screen.getByText('Deep ingesting')).toBeInTheDocument();
  expect(screen.queryByText('Root current')).toBeNull();
  expect(screen.queryByText('Nested fresh')).toBeNull();

  // Nested preselected changed notebook is directly visible and checked, with its folder path and session link.
  const deepChanged = screen.getByLabelText('Select Deep changed');
  expect(deepChanged).toBeChecked();
  expect(within(deepChanged.closest('li')!).getByText(/Work \/ Q4/)).toBeInTheDocument();
  const failedRow = screen.getByLabelText('Select Nested failed').closest('li')!;
  expect(within(failedRow).getByText('OCR crashed')).toBeInTheDocument();
  expect(within(failedRow).getByRole('link', { name: 'View session' })).toHaveAttribute('href', '#/s/remarkable%3Ac');
  await user.click(within(failedRow).getByRole('button', { name: 'Retry Nested failed' }));
  expect(calls.some(([u, i]) => u === 'apps/remarkable/ingest' && JSON.parse(i?.body as string).ids[0] === 'c')).toBe(true);
});

test('desktop 2-pane folder tree sidebar lists All notebooks and nested folders with severity dots and selects into main pane', async () => {
  const user = userEvent.setup();
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');

  const nav = screen.getByRole('navigation', { name: 'Notebook folders' });
  const aside = nav.closest('aside')!;
  expect(aside.className).toContain('hidden');
  expect(aside.className).toContain('lg:block');
  expect(aside.parentElement!.className).toContain('lg:grid-cols-[240px_minmax(0,1fr)]');

  const allBtn = within(nav).getByRole('button', { name: /All notebooks/ });
  expect(allBtn).toHaveAttribute('aria-current', 'page');
  expect(allBtn.className).toContain('bg-soft');
  expect(allBtn.className).toContain('font-semibold');
  expect(allBtn).toHaveTextContent('6');

  const personalBtn = within(nav).getByRole('button', { name: /Personal/ });
  expect(personalBtn).toHaveTextContent('2');
  expect(within(personalBtn).getByLabelText('1 changed').className).toContain('bg-warning');

  // Clicking a deeply nested folder directly jumps the main pane to that folder and highlights it.
  const dndBtn = within(nav).getByRole('button', { name: /DND/ });
  await user.click(dndBtn);
  expect(dndBtn).toHaveAttribute('aria-current', 'page');
  expect(dndBtn.className).toContain('bg-soft');
  expect(dndBtn.className).toContain('font-semibold');
  expect(allBtn).not.toHaveAttribute('aria-current');
  expect(screen.getByLabelText('Select Maps')).toBeInTheDocument();
  expect(screen.queryByText('Campaign Notes')).toBeNull();

  // Clicking All notebooks returns to root.
  await user.click(allBtn);
  expect(allBtn).toHaveAttribute('aria-current', 'page');
  expect(screen.getByText('Campaign Notes')).toBeInTheDocument();
});
