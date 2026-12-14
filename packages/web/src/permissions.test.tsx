import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import { App } from './App.tsx';
import { Fail, FakeSocket, fetchMock, routes, snapshot, useHarness } from './test-harness.ts';

const MODELS = { models: [{ name: 'local/flash', contextWindow: 262144 }], defaultModel: 'local/flash' };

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

test('the Settings page toggles defaultPermissions between Ask and Auto and surfaces errors', async () => {
  routes['PATCH /settings'] = { defaultModel: 'local/flash', defaultPermissions: 'auto' };
  location.hash = '#/settings';
  render(<App />);

  const autoRadio = await screen.findByRole('radio', { name: /^Auto/ });
  const askRadio = screen.getByRole('radio', { name: /^Ask/ });
  expect(askRadio).toBeChecked();

  routes['GET /settings'] = { defaultModel: 'local/flash', defaultPermissions: 'auto' };
  await userEvent.click(autoRadio);
  await waitFor(() => expect(autoRadio).toBeChecked());
  expect(patches('settings')).toEqual([{ defaultPermissions: 'auto' }]);

  routes['PATCH /settings'] = new Fail(500, { detail: 'disk full' });
  await userEvent.click(askRadio);
  expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
});
