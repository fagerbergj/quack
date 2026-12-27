import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { agentGroups, commonModel } from './Agents.tsx';
import { App } from './App.tsx';
import { lineDiff } from './lineDiff.ts';
import { FakeEventSource, jsonRes } from './test-harness.ts';

const detail = (version: number, over: object = {}) => ({
  name: 'reviewer', version, status: 'draft',
  definition: { name: 'reviewer', version, model: 'local/m', description: 'Reviews PRs.', extensions: { coding: {}, github: { maxRevisions: 2 } } },
  prompt: version === 2 ? '# Reviewer\n\nName the file.\nRun tests.' : '# Reviewer\n\nName the file.',
  rubric: { criteria: [{ id: 'catches_real_issues', checks: [{ label: 'Flags a real defect', weight: 'gate' }] }] },
  versions: [{ version: 2, status: 'draft' }, { version: 1, status: 'promoted' }],
  ...over,
});

let promoted: unknown[];
let agentsOverride: unknown[] | undefined;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === 'agents') return jsonRes({ agents: agentsOverride ?? [{ name: 'reviewer', version: 2, status: 'draft', model: 'local/m', description: 'Reviews PRs.' }, { name: 'quack', version: 1, status: 'promoted' }] });
  if (url === 'models') return jsonRes({ models: [] });
  if (url === 'agents/reviewer/promote') { promoted.push(JSON.parse(typeof init?.body === 'string' ? init.body : '')); return jsonRes({}); }
  const v = /^agents\/reviewer(?:\?version=(\d+))?$/.exec(url);
  if (v) return jsonRes(detail(Number(v[1] ?? 2)));
  return jsonRes({ sessions: [] });
});

beforeEach(() => {
  promoted = [];
  agentsOverride = undefined;
  localStorage.clear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => vi.unstubAllGlobals());

const main = () => within(screen.getByRole('main'));
const open = (hash: string) => { location.hash = hash; render(<App />); };

test('the list shows each agent with its description and one version whose mark names its status', async () => {
  open('#/agents');
  const link = await main().findByRole('link', { name: /reviewer/ });
  expect(link.textContent?.match(/v\d+/g)).toEqual(['v2']);
  expect(within(link).getByRole('img')).toHaveAccessibleName('Draft');
  expect(link).not.toHaveTextContent(/Draft|Promoted|Version/);
  expect(link).toHaveTextContent('Reviews PRs.');
  expect(link).toHaveAttribute('href', '#/agents/reviewer');
  expect(link).toHaveAccessibleName('reviewer Reviews PRs. local/m v2 Draft');
  expect(within(main().getByRole('link', { name: /quack/ })).getByRole('img')).toHaveAccessibleName('Promoted: runs unattended');
});

test('promoted agents lead, and with no majority model the lead names none and every row names its own', async () => {
  open('#/agents');
  await main().findByRole('link', { name: /reviewer/ });
  expect(main().getAllByRole('link').map((l) => l.getAttribute('href'))).toEqual(['#/agents/quack', '#/agents/reviewer']);
  expect(main().getByRole('link', { name: /reviewer/ })).toHaveTextContent('local/m');
  expect(main().getByRole('link', { name: /quack/ })).toHaveTextContent('Default model');
  expect(main().queryByText(/ on /)).toBeNull();
  expect(main().getByText('2 agents')).toHaveAttribute('title', '1 promoted');
});

test('the detail renders the prompt as markdown, the rubric as a list and settings as labelled fields', async () => {
  open('#/agents/reviewer');
  fireEvent.click(await main().findByText('Prompt'));
  expect(main().getByRole('heading', { name: 'Reviewer', level: 1 })).toBeInTheDocument();
  expect(main().getByText('Flags a real defect (gate)')).toBeInTheDocument();
  expect(main().getByText('Max revisions')).toBeInTheDocument();
  expect(main().queryByText(/maxRevisions/)).toBeNull();
  expect(main().getByRole('button', { name: 'v1 Promoted: runs unattended' })).toBeInTheDocument();
});

test('the diff reads the prompt change against the version picked', async () => {
  open('#/agents/reviewer');
  fireEvent.click(await main().findByText('Prompt changes'));
  expect(await main().findByText('Run tests.')).toBeInTheDocument();
  expect(main().getByText('Added:', { exact: false })).toBeInTheDocument();
  fireEvent.click(main().getByText('Rubric changes'));
  expect(main().getByText('No changes.')).toBeInTheDocument();
});

test('promoting asks first, then posts the shown version', async () => {
  open('#/agents/reviewer');
  fireEvent.click(await main().findByRole('button', { name: 'Promote' }));
  const dialog = screen.getByRole('dialog', { name: 'Promote reviewer?' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  expect(promoted).toEqual([]);
  fireEvent.click(main().getByRole('button', { name: 'Promote' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Promote' }));
  await vi.waitFor(() => expect(promoted).toEqual([{ version: 2 }]));
});

test('Agents is a bottom-bar choice, not a default', async () => {
  open('#/settings');
  expect(await screen.findByRole('checkbox', { name: 'Agents' })).not.toBeChecked();
  expect(within(screen.getAllByRole('navigation', { name: 'Main' })[1]!).queryByRole('link', { name: 'Agents' })).toBeNull();
});

test('lineDiff marks changes, trims distant context and reports no change as empty', () => {
  expect(lineDiff('a\nb', 'a\nb')).toEqual([]);
  const long = Array.from({ length: 12 }, (_, i) => `l${i}`).join('\n');
  expect(lineDiff(long, long.replace('l6', 'x')).map((l) => l.kind)).toEqual(['gap', 'same', 'same', 'del', 'add', 'same', 'same', 'gap']);
});

test('agents sharing a name prefix group under it, and the groups sort by prefix', () => {
  const agent = (name: string, status: 'draft' | 'promoted' = 'draft') => ({ name, version: 1, status, model: 'local/m' });
  const groups = agentGroups([agent('sleeper-retro'), agent('reviewer', 'promoted'), agent('zeta-b', 'promoted'), agent('sleeper-digest'), agent('zeta-a'), agent('remarkable-ingest'), agent('contracts')]);
  expect(groups.map((g) => [g.prefix, g.agents.map((a) => a.name)])).toEqual([
    ['', ['reviewer', 'contracts', 'remarkable-ingest']],
    ['sleeper', ['sleeper-digest', 'sleeper-retro']],
    ['zeta', ['zeta-b', 'zeta-a']],
  ]);
});

test('with one model for all, the lead names it once and no row repeats it', async () => {
  agentsOverride = [{ name: 'sleeper-retro', version: 6, status: 'draft', model: 'local/m' }, { name: 'sleeper-digest', version: 3, status: 'draft', model: 'local/m' }];
  open('#/agents');
  const group = await main().findByRole('region', { name: 'sleeper agents' });
  expect(within(group).getByRole('heading')).toHaveAccessibleName('sleeper 2');
  expect(main().getByText(/local\/m/)).toBeInTheDocument();
  expect(within(group).getAllByRole('link').map((l) => l.textContent)).toEqual(['sleeper-digest v3 ›', 'sleeper-retro v6 ›']);
});

test('agents with no pinned model keep default-model info in tooltip without repeating Default model chips', async () => {
  agentsOverride = [{ name: 'contracts', version: 19, status: 'draft' }, { name: 'reviewer', version: 16, status: 'promoted' }];
  open('#/agents');
  await main().findByRole('link', { name: /contracts/ });
  expect(main().getByText('2 agents')).toHaveAttribute('title', '1 promoted, all on the default model');
  expect(main().queryByText('Default model')).toBeNull();
});

test('one agent reads cleanly with secondary promoted/model metadata tucked in tooltip', async () => {
  agentsOverride = [{ name: 'reviewer', version: 16, status: 'promoted' }];
  open('#/agents');
  await main().findByRole('link', { name: /reviewer/ });
  const lead = main().getByText('1 agent');
  expect(lead.textContent).toBe('1 agent');
  expect(lead).toHaveAttribute('title', '1 promoted, all on the default model');
});

test('commonModel names a model only when more than half run it: none on a tie or an empty list', () => {
  const agent = (name: string, model?: string) => ({ name, version: 1, status: 'draft' as const, ...(model && { model }) });
  expect(commonModel([agent('a'), agent('b'), agent('c', 'local/m')])).toEqual({ model: 'Default model', all: false });
  expect(commonModel([agent('a', 'x'), agent('b', 'x'), agent('c', 'y'), agent('d', 'y')])).toEqual({ model: undefined, all: false });
  expect(commonModel([])).toEqual({ model: undefined, all: true });
});

test('the list displays grouped workflows alongside the top-level agent', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === 'agents') return jsonRes({ agents: [{ name: 'quack', version: 20, status: 'promoted' }] });
    if (url === 'workflows') return jsonRes({ workflows: [
      { name: 'sleeper.lineup', description: 'Weekly start/sit lineup.', retention: { idleDays: 30 }, aliases: ['sleeper-lineup'] },
      { name: 'sleeper.waivers', description: 'Waiver wire rankings.', retention: { idleDays: 30 } },
      { name: 'remarkable.ingest', description: 'Transcribes notebooks.' },
    ] });
    return jsonRes({ sessions: [] });
  }));
  open('#/agents');
  expect(await main().findByRole('link', { name: /quack/ })).toHaveAttribute('href', '#/agents/quack');
  expect(main().getByText('1 agent, 3 workflows')).toBeInTheDocument();
  const lineupLink = within(main().getByRole('region', { name: 'sleeper workflows' })).getByRole('link', { name: /sleeper\.lineup/ });
  expect(lineupLink).toHaveAttribute('href', '#/agents/sleeper.lineup');
  expect(lineupLink).toHaveAttribute('title', 'Retained for 30 idle days');
  expect(within(main().getByRole('region', { name: 'Workflows' })).getByRole('link', { name: /remarkable\.ingest/ })).toHaveAttribute('href', '#/agents/remarkable.ingest');
  expect(main().queryByText('30d retention')).toBeNull();
});

test('a failing GET /workflows surfaces an error instead of silently hiding workflows', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === 'agents') return jsonRes({ agents: [{ name: 'quack', version: 20, status: 'promoted' }] });
    if (url === 'workflows') return jsonRes({ detail: 'workflows failed' }, 500);
    return jsonRes({ sessions: [] });
  }));
  open('#/agents');
  expect(await main().findByRole('alert')).toHaveTextContent(/workflows failed/);
});

test('AgentView renders arrays of objects in settings without [object Object]', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => jsonRes(
    url === 'agents/quack'
      ? { name: 'quack', version: 2, status: 'promoted', versions: [{ version: 2, status: 'promoted' }], prompt: 'Be helpful.', definition: { name: 'quack', rules: [{ path: 'src/', action: 'allow' }] } }
      : { sessions: [] },
  )));
  open('#/agents/quack');
  expect(await main().findByText('src/')).toBeInTheDocument();
  expect(main().getByText('allow')).toBeInTheDocument();
  expect(main().queryByText(/\[object Object\]/)).toBeNull();
});
