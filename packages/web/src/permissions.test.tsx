import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import { setSessionPermissions } from './api.ts';
import { App } from './App.tsx';
import { assistant, entry, Fail, FakeSocket, fetchMock, routes, snapshot, useHarness } from './test-harness.ts';

const MODELS = { models: [{ name: 'local/flash', contextWindow: 262144 }, { name: 'local/big', contextWindow: 131072 }], defaultModel: 'local/flash' };

useHarness(() => ({
  'GET /sessions': { sessions: [] },
  'GET /agents': { agents: [] },
  'GET /asks': { asks: [] },
  'GET /models': MODELS,
  'GET /settings': { defaultModel: 'local/flash', defaultPermissions: 'ask' },
}));

const patches = (path: string) =>
  fetchMock.mock.calls.filter(([url, init]) => url === path && init?.method === 'PATCH').map(([, init]) => JSON.parse(typeof init?.body === 'string' ? init.body : ''));

function openSession() {
  location.hash = '#/s/ui%3Au1';
  render(<App />);
  const ws = FakeSocket.all[0]!;
  ws.open();
  ws.frame(snapshot());
  return ws;
}

test('the composer shows Permissions beside Model, toggles between Ask and Auto, and clears back to Settings default', async () => {
  routes['GET /sessions/ui%3Au1'] = { key: 'ui:u1', resolvedModel: 'local/flash', resolvedPermissions: 'ask' };
  routes['PATCH /sessions/ui%3Au1'] = { key: 'ui:u1', resolvedModel: 'local/flash', permissions: 'auto', resolvedPermissions: 'auto' };
  const ws = openSession();

  const picker = await screen.findByRole('combobox', { name: 'Permissions:' });
  await waitFor(() => expect(picker).toHaveValue('ask'));
  // ModelPicker and PermissionsPicker coalesce their concurrent GET /sessions/:key read into a single request.
  expect(fetchMock.mock.calls.filter(([url, init]) => url === 'sessions/ui%3Au1' && (!init?.method || init.method === 'GET'))).toHaveLength(1);

  // Enter on the focused permissions picker must never submit the draft.
  await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'draft text');
  picker.focus();
  expect(fireEvent.keyDown(picker, { key: 'Enter' })).toBe(false);
  expect(ws.sent).toEqual([]);

  await userEvent.selectOptions(picker, 'auto');
  await waitFor(() => expect(picker).toHaveValue('auto'));
  expect(patches('sessions/ui%3Au1')).toEqual([{ permissions: 'auto' }]);

  // Selecting Ask (which matches the Settings default) clears the session override with null.
  routes['PATCH /sessions/ui%3Au1'] = { key: 'ui:u1', resolvedModel: 'local/flash', resolvedPermissions: 'ask' };
  await userEvent.selectOptions(picker, 'ask');
  await waitFor(() => expect(picker).toHaveValue('ask'));
  expect(patches('sessions/ui%3Au1')).toEqual([{ permissions: 'auto' }, { permissions: null }]);
});

test('the Settings page toggles defaultPermissions between Auto and Ask and surfaces errors', async () => {
  const baseCfg = {
    onboardingNeeded: false,
    general: { defaultModel: 'local/flash', defaultPermissions: 'auto' },
    providers: [],
    extensions: [],
    secrets: [],
    masterKey: { source: 'auto', keyVersion: 1 },
  };
  routes['GET /config'] = baseCfg;
  routes['PATCH /config/general'] = { general: { ...baseCfg.general, defaultPermissions: 'ask' } };
  location.hash = '#/settings/permissions';
  render(<App />);

  const autoBtn = await screen.findByRole('button', { name: 'Auto' });
  const askBtn = screen.getByRole('button', { name: 'Ask' });
  expect(autoBtn).toHaveAttribute('aria-pressed', 'true');

  routes['GET /config'] = { ...baseCfg, general: { ...baseCfg.general, defaultPermissions: 'ask' } };
  await userEvent.click(askBtn);
  await waitFor(() => expect(askBtn).toHaveAttribute('aria-pressed', 'true'));
  expect(patches('config/general')).toEqual([{ defaultPermissions: 'ask' }]);

  routes['PATCH /config/general'] = new Fail(500, { detail: 'disk full' });
  await userEvent.click(autoBtn);
  expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
});

test('Model and Permissions pickers stay live-synced via onSessionModelChange without leaking across sessions', async () => {
  routes['GET /sessions/ui%3Au1'] = { key: 'ui:u1', resolvedModel: 'local/flash', resolvedPermissions: 'ask' };
  routes['PATCH /sessions/ui%3Au1'] = { key: 'ui:u1', model: 'local/big', resolvedModel: 'local/big', permissions: 'auto', resolvedPermissions: 'auto' };
  routes['PATCH /sessions/ui%3Au2'] = { key: 'ui:u2', model: 'local/big', resolvedModel: 'local/big', permissions: 'auto', resolvedPermissions: 'auto' };
  openSession();

  const modelPicker = await screen.findByRole('combobox', { name: 'Model:' });
  const permPicker = await screen.findByRole('combobox', { name: 'Permissions:' });
  await waitFor(() => expect(modelPicker).toHaveValue('local/flash'));
  await waitFor(() => expect(permPicker).toHaveValue('ask'));

  // Saving permissions updates the sibling Model picker from the returned SessionModel.
  await userEvent.selectOptions(permPicker, 'auto');
  await waitFor(() => expect(permPicker).toHaveValue('auto'));
  await waitFor(() => expect(modelPicker).toHaveValue('local/big'));

  // Saving model updates the sibling Permissions picker and clears overrides cleanly.
  routes['PATCH /sessions/ui%3Au1'] = { key: 'ui:u1', resolvedModel: 'local/flash', resolvedPermissions: 'ask' };
  await userEvent.selectOptions(modelPicker, 'local/flash');
  await waitFor(() => expect(modelPicker).toHaveValue('local/flash'));
  await waitFor(() => expect(permPicker).toHaveValue('ask'));

  // Changes on another session never leak into the active session's pickers.
  await act(async () => { await setSessionPermissions('ui:u2', 'auto'); });
  expect(modelPicker).toHaveValue('local/flash');
  expect(permPicker).toHaveValue('ask');
});

test('standing.autoApproved from the session socket annotates the matching step in the transcript', async () => {
  routes['GET /sessions/ui%3Au1'] = { key: 'ui:u1', resolvedModel: 'local/flash', resolvedPermissions: 'auto' };
  const ws = openSession();
  ws.frame(snapshot({
    entries: [
      entry('e1', [assistant([{ type: 'toolCall', id: 'c-1', name: 'gmail_trash', arguments: { id: 'm-1' } }])]),
      { ...entry('e2', [{ role: 'toolResult', timestamp: 120, toolCallId: 'c-1', toolName: 'gmail_trash', content: [{ type: 'text', text: 'trashed' }], isError: false }]), byTaskId: 7 },
    ],
  }));
  ws.frame({
    type: 'standing',
    questions: [],
    failures: [],
    approvals: [],
    autoApproved: [{ id: '7', callId: 'c-1', tool: 'gmail_trash', reason: '[clef/clef] Matched explicit user request', at: 115 }],
  });

  const badge = await screen.findByText('Auto-approved');
  expect(badge).toHaveAttribute('title', '[clef/clef] Matched explicit user request');
  expect(screen.getByText(/Matched explicit user request/)).toBeInTheDocument();
});
