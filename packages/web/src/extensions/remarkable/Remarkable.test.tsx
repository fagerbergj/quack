import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { More } from '../../More.tsx';
import { jsonRes } from '../../test-harness.ts';
import { remarkable } from './index.ts';
import { Remarkable } from './Remarkable.tsx';

const nb = (id: string, name: string, state: string, over: object = {}) => ({ id, name, folder: false, modified: '2026-10-01T12:00:00Z', state, ...over });
const dir = (id: string, name: string, children: object[]) => ({ id, name, folder: true, modified: '', children });
const TREE = [
  nb('a', 'Campaign Notes', 'changed'),
  nb('b', 'Fresh pad', 'new'),
  nb('c', 'Broken pad', 'failed', { error: 'distributor answered 500' }),
  nb('d', 'Old pad', 'current'),
  dir('f', 'Personal', [nb('e', 'Dice log', 'changed'), dir('g', 'DND', [nb('h', 'Maps', 'new')])]),
];

const calls: Array<[string, RequestInit | undefined]> = [];
const stubTree = (tree: object[]) => vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
  calls.push([url, init]);
  return jsonRes(init?.method === 'POST' ? { batch: 'x' } : { tree });
}));

beforeEach(() => {
  calls.length = 0;
  stubTree(TREE);
});
afterEach(() => vi.unstubAllGlobals());

test('each notebook shows its ingest state, complete header counts, and only changed ones start selected', async () => {
  render(<Remarkable rows={undefined} />);
  expect(await screen.findByText('1 failed, 2 changed, 2 new')).toBeInTheDocument();
  for (const [name, label] of [['Campaign Notes', 'Changed'], ['Fresh pad', 'New'], ['Broken pad', 'Ingest failed']]) {
    expect(within(screen.getByLabelText(`Select ${name}`).closest('li')!).getByRole('img', { name: label })).toBeInTheDocument();
  }
  expect(within(screen.getByLabelText('Select Old pad').closest('li')!).queryByRole('img')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Select Campaign Notes' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'Select Fresh pad' })).not.toBeChecked();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.getByText('2 selected')).toBeInTheDocument();
});

test('a failed notebook shows its error subtitle and exposes Retry inside its action menu', async () => {
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Broken pad');
  const row = screen.getByLabelText('Select Broken pad').closest('li')!;
  expect(row.querySelector('details')).toBeNull();
  expect(within(row).getByText('distributor answered 500')).toBeInTheDocument();

  fireEvent.click(within(row).getByRole('button', { name: 'Actions for Broken pad' }));
  fireEvent.click(within(row).getByRole('menuitem', { name: 'Retry' }));
  await waitFor(() => expect(calls.some(([, i]) => i?.method === 'POST')).toBe(true));
  const post = calls.find(([, i]) => i?.method === 'POST')!;
  expect(post[0]).toBe('apps/remarkable/ingest');
  expect(JSON.parse(post[1]!.body as string)).toEqual({ ids: ['c'] });
  expect(screen.getByText('2 selected')).toBeInTheDocument();
});

test('FolderRow rolls up recursive failed, changed, and ingesting counts and header shows all active states', async () => {
  stubTree([
    dir('work', 'Work', [nb('w1', 'Standup', 'changed'), dir('projects', 'Projects', [nb('p1', 'Spec', 'failed', { error: 'timeout' }), nb('p2', 'Roadmap', 'ingesting')])]),
    dir('archive', 'Archive', [nb('a1', 'Old', 'current'), nb('a2', 'Unread', 'new')]),
  ]);
  render(<Remarkable rows={undefined} />);
  expect(await screen.findByText('1 failed, 1 changed, 1 ingesting, 1 new')).toBeInTheDocument();

  const contents = screen.getByRole('region', { name: 'Folder contents' });
  const workBtn = within(contents).getByRole('button', { name: /Work/ });
  expect(within(workBtn).getByRole('img', { name: '1 failed, 1 changed, 1 ingesting' })).toBeInTheDocument();
  expect(within(within(contents).getByRole('button', { name: /Archive/ })).queryByRole('img')).toBeNull();
});

test('breadcrumbs and action menu items meet minimum target sizing', async () => {
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');
  fireEvent.click(screen.getByRole('button', { name: 'Actions for Campaign Notes' }));
  expect(screen.getByRole('menuitem', { name: 'View transcript' }).className).toContain('min-h-11');
  fireEvent.click(within(screen.getByRole('region', { name: 'Folder contents' })).getByRole('button', { name: /Personal/ }));
  expect(within(screen.getByRole('navigation', { name: 'Folder' })).getByRole('button', { name: 'My files' }).className).toContain('min-h-8');
});

test('folders navigate by breadcrumb chips and selection survives the move', async () => {
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');
  const contents = screen.getByRole('region', { name: 'Folder contents' });
  fireEvent.click(within(contents).getByRole('button', { name: /Personal/ }));
  expect(within(screen.getByRole('navigation', { name: 'Folder' })).getByText('Personal')).toHaveAttribute('aria-current', 'page');
  expect(screen.getByLabelText('Select Dice log')).toBeChecked();
  fireEvent.click(within(contents).getByRole('button', { name: /DND/ }));
  fireEvent.click(screen.getByLabelText('Select Maps'));
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Folder' })).getByRole('button', { name: 'My files' }));
  expect(screen.getByText('3 selected')).toBeInTheDocument();
});

test('Ingest sends the selected ids, then clears the selection', async () => {
  render(<Remarkable rows={undefined} />);
  fireEvent.click(await screen.findByLabelText('Select Broken pad'));
  fireEvent.click(screen.getByRole('button', { name: 'Ingest 3 notebooks' }));
  await waitFor(() => expect(screen.queryByText(/selected/)).toBeNull());
  const post = calls.find(([, i]) => i?.method === 'POST')!;
  expect(post[0]).toBe('apps/remarkable/ingest');
  expect(JSON.parse(post[1]!.body as string).ids.sort()).toEqual(['a', 'c', 'e']);
  expect(screen.queryByRole('button', { name: /^Ingest/ })).toBeNull();
});

test('More lists every app as a row and the reMarkable row says how many changed', async () => {
  render(<More />);
  expect(screen.queryByRole('link', { name: /Sleeper/ })).toBeNull();
  const link = screen.getByRole('link', { name: /reMarkable/ });
  expect(link).toBeInTheDocument();
  expect(await within(link).findByText('2 changed')).toBeInTheDocument();
});

test('ingested notebooks link to their session via ActionMenu while new notebooks do not', async () => {
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');
  expect(screen.queryByRole('button', { name: 'Actions for Fresh pad' })).toBeNull();
  const hrefs: Array<string | null> = [];
  for (const [name, item] of [['Campaign Notes', 'View transcript'], ['Broken pad', 'View session'], ['Old pad', 'View transcript']] as const) {
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${name}` }));
    hrefs.push(within(screen.getByRole('menu', { name: `Actions for ${name}` })).getByRole('menuitem', { name: item }).getAttribute('href'));
  }
  expect(hrefs).toEqual(['#/s/remarkable%3Aa', '#/s/remarkable%3Ac', '#/s/remarkable%3Ad']);
});

test('status reports failed or new notebooks instead of saying everything is up to date', async () => {
  stubTree([nb('c', 'Broken pad', 'failed'), nb('b', 'Fresh pad', 'new')]);
  render(<Remarkable rows={undefined} />);
  expect(await screen.findByText('1 failed, 1 new')).toBeInTheDocument();
  expect(screen.queryByText('Everything is up to date')).toBeNull();
  const row = screen.getByLabelText('Select Broken pad').closest('li')!;
  expect(within(row).getByText('Ingest failed.')).toBeInTheDocument();
  fireEvent.click(within(row).getByRole('button', { name: 'Actions for Broken pad' }));
  expect(within(row).getByRole('menuitem', { name: 'Retry' })).toBeInTheDocument();
});

test('remarkable.transcript artifact renders readable document pages instead of raw JSON', () => {
  const content = JSON.stringify({
    kind: 'remarkable.transcript', document: { id: 'nb-1', name: 'Rack Plan', version: 'v1' }, topic: 'Home Networking',
    pages: [{ page: 1, text: '## Switches\nUse SG3218XP-M2.' }, { page: 2, text: 'Label every patch port.' }],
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
  render(<Remarkable rows={undefined} />);
  await screen.findByText('Campaign Notes');

  const folderBox = screen.getByRole('checkbox', { name: 'Select folder Personal' }) as HTMLInputElement;
  expect(folderBox.indeterminate).toBe(true);
  expect(folderBox).toHaveAttribute('aria-checked', 'mixed');
  expect(screen.getByText('2 selected')).toBeInTheDocument();

  fireEvent.click(folderBox);
  expect(folderBox.indeterminate).toBe(false);
  expect(folderBox).toBeChecked();
  expect(screen.getByText('3 selected')).toBeInTheDocument();
  expect(screen.getByText('Campaign Notes')).toBeInTheDocument();

  fireEvent.click(folderBox);
  expect(folderBox.indeterminate).toBe(false);
  expect(folderBox).not.toBeChecked();
  expect(screen.getByText('1 selected')).toBeInTheDocument();
});

test('Needs attention tab surfaces failed, changed, and ingesting notebooks across all nested folders in one flat list', async () => {
  stubTree([
    nb('a', 'Root changed', 'changed'),
    nb('b', 'Root current', 'current'),
    dir('f1', 'Work', [
      nb('c', 'Nested failed', 'failed', { error: 'OCR crashed' }),
      nb('d', 'Nested fresh', 'new'),
      dir('f2', 'Q4', [nb('e', 'Deep ingesting', 'ingesting'), nb('f', 'Deep changed', 'changed')]),
    ]),
  ]);

  render(<Remarkable rows={undefined} />);
  const attentionTab = await screen.findByRole('tab', { name: /Needs attention/ });
  expect(within(attentionTab).getByText('4')).toBeInTheDocument();

  fireEvent.click(attentionTab);
  for (const label of ['Nested failed', 'Root changed', 'Deep changed', 'Deep ingesting']) expect(screen.getByText(label)).toBeInTheDocument();
  expect(screen.queryByText('Root current')).toBeNull();
  expect(screen.queryByText('Nested fresh')).toBeNull();

  const deepChanged = screen.getByLabelText('Select Deep changed');
  expect(deepChanged).toBeChecked();
  expect(within(deepChanged.closest('li')!).getByText(/Work \/ Q4/)).toBeInTheDocument();
  const failedRow = screen.getByLabelText('Select Nested failed').closest('li')!;
  expect(within(failedRow).getByText('OCR crashed')).toBeInTheDocument();
  fireEvent.click(within(failedRow).getByRole('button', { name: 'Actions for Nested failed' }));
  expect(within(failedRow).getByRole('menuitem', { name: 'View session' })).toHaveAttribute('href', '#/s/remarkable%3Ac');
  fireEvent.click(within(failedRow).getByRole('menuitem', { name: 'Retry' }));
  await waitFor(() => expect(calls.some(([u, i]) => u === 'apps/remarkable/ingest' && JSON.parse(i?.body as string).ids[0] === 'c')).toBe(true));
});

test('desktop 2-pane folder tree sidebar lists All notebooks and nested folders with severity dots and selects into main pane', async () => {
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
  expect(within(personalBtn).getByRole('img', { name: '1 changed' }).className).toContain('bg-warning');

  const dndBtn = within(nav).getByRole('button', { name: /DND/ });
  fireEvent.click(dndBtn);
  expect(dndBtn).toHaveAttribute('aria-current', 'page');
  expect(dndBtn.className).toContain('bg-soft');
  expect(dndBtn.className).toContain('font-semibold');
  expect(allBtn).not.toHaveAttribute('aria-current');
  expect(screen.getByLabelText('Select Maps')).toBeInTheDocument();
  expect(screen.queryByText('Campaign Notes')).toBeNull();

  fireEvent.click(allBtn);
  expect(allBtn).toHaveAttribute('aria-current', 'page');
  expect(screen.getByText('Campaign Notes')).toBeInTheDocument();
});

test('navigating into a folder after a stale subfolder disappears uses the resolved path instead of stale pathIds', async () => {
  let currentTree = [
    dir('f', 'Personal', [
      dir('gone', 'Deleted', [nb('n1', 'Old note', 'current')]),
      dir('keep', 'Keep', [nb('n2', 'Kept note', 'current')]),
    ]),
  ];
  vi.stubGlobal('fetch', vi.fn(async () => jsonRes({ tree: currentTree })));

  render(<Remarkable rows={undefined} />);
  const contents = await screen.findByRole('region', { name: 'Folder contents' });
  fireEvent.click(within(contents).getByRole('button', { name: /Personal/ }));
  fireEvent.click(within(contents).getByRole('button', { name: /Deleted/ }));
  expect(screen.getByLabelText('Select Old note')).toBeInTheDocument();

  currentTree = [dir('f', 'Personal', [dir('keep', 'Keep', [nb('n2', 'Kept note', 'current')])])];
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(within(contents).getByRole('button', { name: /Keep/ })).toBeInTheDocument());

  fireEvent.click(within(contents).getByRole('button', { name: /Keep/ }));
  expect(screen.getByLabelText('Select Kept note')).toBeInTheDocument();
});
