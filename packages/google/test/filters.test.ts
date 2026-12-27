import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { resolveApproval } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { buildAuthUrl, GOOGLE_SCOPES, googleSessionExtensions, googleTools } from '../src/index.ts';
import { createTestGoogleApp, openGoogleSession, seedGoogleAccount, textOf, waitForOpenApproval } from './helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

test('GOOGLE_SCOPES requests gmail.settings.basic, filter tools honor deferred mode, and no outbound email send tool or route exists', async () => {
  assert.ok(GOOGLE_SCOPES.includes('https://www.googleapis.com/auth/gmail.modify'));
  assert.ok(GOOGLE_SCOPES.includes('https://www.googleapis.com/auth/gmail.settings.basic'));
  const url = new URL(buildAuthUrl({ clientId: 'cid', redirectUri: 'https://quack.test/cb', state: 'st' }));
  assert.ok((url.searchParams.get('scope') ?? '').split(' ').includes('https://www.googleapis.com/auth/gmail.settings.basic'));

  const deferred = googleTools({ deferred: true });
  for (const name of ['gmail_list_filters', 'gmail_create_filter', 'gmail_delete_filter']) {
    const tool = deferred.find((t) => t.name === name);
    assert.ok(tool, `expected ${name} in googleTools`);
    assert.equal(tool.deferred, true, `expected ${name} to be deferred`);
  }
  assert.equal(deferred.some((t) => t.name === 'gmail_send'), false, 'gmail_send must not be registered');

  const { app, appFetch } = createTestGoogleApp({ dbPath: join(dirs.make('quack-google-nosend-'), 'google.sqlite') });
  try {
    const res = await appFetch('http://g.test/gmail/send', { method: 'POST', body: JSON.stringify({ account: 'me@gmail.com', to: 'a@b.com', subject: 'Hi', body: 'Hello' }) });
    assert.equal(res.status, 404);
  } finally {
    await app.stop?.();
  }
});

test('Gmail filter tools list, create, and delete filters behind human approval with readable previews', async () => {
  const dir = dirs.make('quack-google-filters-');
  const dbPath = join(dir, 'google.sqlite');
  seedGoogleAccount(dbPath);

  const filters: Array<{ id: string; criteria: Record<string, unknown>; action: Record<string, unknown> }> = [
    { id: 'flt-1', criteria: { from: 'news@blog.example' }, action: { addLabelIds: ['Label_2'], removeLabelIds: ['INBOX'] } },
  ];
  const deletedIds: string[] = [];

  const fakeGoogle: typeof fetch = (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (url.includes('oauth2.googleapis.com/token')) return Response.json({ access_token: 'at-1', expires_in: 3600 });
    if (url.endsWith('/gmail/v1/users/me/labels')) {
      return Response.json({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'Label_1', name: 'Receipts', type: 'user' }, { id: 'Label_2', name: 'Newsletters', type: 'user' }] });
    }
    if (url.endsWith('/gmail/v1/users/me/settings/filters') && method === 'GET') return Response.json({ filter: filters });
    if (url.endsWith('/gmail/v1/users/me/settings/filters') && method === 'POST') {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { criteria: Record<string, unknown>; action: Record<string, unknown> };
      const created = { id: 'flt-2', criteria: body.criteria, action: body.action };
      filters.push(created);
      return Response.json(created, { status: 200 });
    }
    const delMatch = /\/gmail\/v1\/users\/me\/settings\/filters\/([^/?]+)$/.exec(url);
    if (delMatch && method === 'DELETE') {
      deletedIds.push(decodeURIComponent(delMatch[1]!));
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const { app, appFetch } = createTestGoogleApp({ dbPath }, { googleFetch: fakeGoogle });
  try {
    const tools = googleTools({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch });
    const byName = (n: string) => tools.find((t) => t.name === n)!;

    const listed = textOf(await byName('gmail_list_filters').execute({} as never, {} as never, {} as never));
    assert.match(listed, /id=flt-1 \| Match: from:news@blog\.example \| Action: add Label_2; remove INBOX \(archive\)/);

    const noCriteria = await byName('gmail_create_filter').execute({ addLabelIds: ['Label_1'] } as never, {} as never, {} as never);
    assert.equal(noCriteria.isError, true);
    assert.match(textOf(noCriteria), /at least one filter criterion/);
    const noAction = await byName('gmail_create_filter').execute({ from: 'billing@vendor.example' } as never, {} as never, {} as never);
    assert.equal(noAction.isError, true);
    assert.match(textOf(noAction), /at least one filter action/);

    assert.equal((await appFetch('http://g.test/gmail/filters', { method: 'POST', body: JSON.stringify({ account: 'me@gmail.com', addLabelIds: ['Label_1'] }) })).status, 400);
    assert.equal((await appFetch('http://g.test/gmail/filters', { method: 'POST', body: JSON.stringify({ account: 'me@gmail.com', from: 'a@b.com' }) })).status, 400);

    const sess = await openGoogleSession({
      dir: join(dir, 'sess'),
      modelId: 'faux-filters',
      responses: [
        fauxAssistantMessage(fauxToolCall('gmail_create_filter', { from: 'receipts@shop.example', hasAttachment: true, addLabelIds: ['Label_1'], removeLabelIds: ['INBOX', 'UNREAD'] }), { stopReason: 'toolUse' }),
        fauxAssistantMessage(fauxToolCall('gmail_delete_filter', { filterId: 'flt-1' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage('Filters updated.'),
      ],
      extensions: googleSessionExtensions({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch }),
    });

    try {
      await sess.submit('manage filters', 'r-1');

      const createAsk = await waitForOpenApproval(sess);
      assert.equal(createAsk.tool, 'gmail_create_filter');
      const ca = createAsk.args as { approvalSummary?: string; preview?: Array<{ title: string; subtitle?: string }> };
      assert.equal(ca.approvalSummary, 'Create Gmail filter (from:receipts@shop.example, has:attachment) on me@gmail.com');
      assert.deepEqual(ca.preview, [
        { title: 'Match criteria', subtitle: 'from:receipts@shop.example, has:attachment' },
        { title: 'Actions', subtitle: 'add Receipts (Label_1); remove INBOX (archive), UNREAD (mark read)' },
      ]);
      await resolveApproval(sess.root, createAsk.id, { decision: 'approve', by: { kind: 'person', name: 'jason' } }, ctx);

      const delAsk = await waitForOpenApproval(sess);
      assert.equal(delAsk.tool, 'gmail_delete_filter');
      const da = delAsk.args as { approvalSummary?: string; preview?: Array<{ title: string; subtitle?: string }> };
      assert.equal(da.approvalSummary, 'Delete Gmail filter (from:news@blog.example) on me@gmail.com');
      assert.deepEqual(da.preview, [
        { title: 'Match criteria', subtitle: 'from:news@blog.example' },
        { title: 'Actions', subtitle: 'add Newsletters (Label_2); remove INBOX (archive)' },
        { title: 'Filter ID', subtitle: 'flt-1' },
      ]);
      await resolveApproval(sess.root, delAsk.id, { decision: 'approve', by: { kind: 'person', name: 'jason' } }, ctx);

      assert.equal((await sess.submit('manage filters', 'r-1', true)).status, 'done');
      assert.deepEqual(deletedIds, ['flt-1']);
      assert.deepEqual(filters[1], {
        id: 'flt-2',
        criteria: { from: 'receipts@shop.example', hasAttachment: true },
        action: { addLabelIds: ['Label_1'], removeLabelIds: ['INBOX', 'UNREAD'] },
      });
    } finally {
      await sess.close();
    }
  } finally {
    await app.stop?.();
  }
});

test('Google 403 insufficientPermissions returns clear guidance to reconnect on #/google', async () => {
  const dbPath = join(dirs.make('quack-google-403-'), 'google.sqlite');
  seedGoogleAccount(dbPath, { scopes: ['https://www.googleapis.com/auth/gmail.modify'] });

  let callCount = 0;
  const fakeGoogle: typeof fetch = (async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('oauth2.googleapis.com/token')) return Response.json({ access_token: 'at-1', expires_in: 3600 });
    if (url.includes('/settings/filters')) {
      callCount++;
      const err = callCount === 1
        ? { code: 403, message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions', message: 'Insufficient Permission' }] }
        : { code: 403, message: 'Forbidden', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] };
      return Response.json({ error: err }, { status: 403 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const { app, appFetch } = createTestGoogleApp({ dbPath }, { googleFetch: fakeGoogle });
  try {
    const listFilters = googleTools({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch }).find((t) => t.name === 'gmail_list_filters')!;
    const out1 = textOf(await listFilters.execute({} as never, {} as never, {} as never));
    assert.match(out1, /me@gmail\.com/);
    assert.match(out1, /#\/google/);
    assert.match(out1, /Reconnect/i);

    const postRes = await appFetch('http://g.test/gmail/filters', { method: 'POST', body: JSON.stringify({ account: 'me@gmail.com', from: 'a@b.com', removeLabelIds: ['INBOX'] }) });
    assert.equal(postRes.status, 403);
    const errBody = (await postRes.json()) as { detail?: string };
    assert.match(errBody.detail ?? '', /#\/google/);
    assert.match(errBody.detail ?? '', /Reconnect/i);
  } finally {
    await app.stop?.();
  }
});

test('gmail_list_filters handles HTTP 204 / empty response without throwing', async () => {
  const dbPath = join(dirs.make('quack-google-204-'), 'google.sqlite');
  seedGoogleAccount(dbPath);
  const fakeGoogle: typeof fetch = (async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('oauth2.googleapis.com/token')) return Response.json({ access_token: 'at-1', expires_in: 3600 });
    if (url.endsWith('/gmail/v1/users/me/settings/filters')) return new Response(null, { status: 204 });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const { app, appFetch } = createTestGoogleApp({ dbPath }, { googleFetch: fakeGoogle });
  try {
    const listFilters = googleTools({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch }).find((t) => t.name === 'gmail_list_filters')!;
    assert.equal(textOf(await listFilters.execute({} as never, {} as never, {} as never)), 'No Gmail filters found.');
  } finally {
    await app.stop?.();
  }
});
