import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Approvals, inProcessFetch, resolveApproval, type AppContext, type Approval } from '@quack/sdk';
import { openSession } from '@quack/session';
import { buildAuthUrl, createGoogleApp, GOOGLE_SCOPES, googleSessionExtensions, googleTools, openGoogleDb } from '../src/index.ts';

const textOf = (out: { output?: ReadonlyArray<{ type: string; text?: string }> }) => out.output?.[0]?.text ?? '';

function makeCtx(dbPath: string): AppContext {
  return {
    settings: {},
    dbPath,
    distributorUrl: 'http://dist.test',
    fetch,
    peerFetch: () => fetch,
    deployment: {},
    env: { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csec' },
    subscribe: () => () => {},
  } as never;
}

async function waitForOpenApproval(sess: Awaited<ReturnType<typeof openSession>>): Promise<Approval & { id: string }> {
  await sess.root.commit(async (tx) => { await tx.doc(Approvals, sess.root.id); }, ctx);
  const watch = (await sess.harness.watchDoc(Approvals, sess.root.id, ctx))!;
  const openOf = () => Object.entries(watch.value?.items ?? {}).filter(([, a]) => !a.verdict && !a.withdrawn).map(([id, a]) => ({ id, ...a }));
  try {
    return await new Promise<Approval & { id: string }>((resolve) => {
      const hit = openOf()[0];
      if (hit) return resolve(hit);
      watch.start(async () => {
        const next = openOf()[0];
        if (next) resolve(next);
      });
    });
  } finally {
    await watch.stop();
  }
}

test('GOOGLE_SCOPES requests gmail.settings.basic, filter tools honor deferred mode, and no outbound email send tool or route exists', async () => {
  assert.ok(GOOGLE_SCOPES.includes('https://www.googleapis.com/auth/gmail.modify'));
  assert.ok(GOOGLE_SCOPES.includes('https://www.googleapis.com/auth/gmail.settings.basic'));
  const url = new URL(buildAuthUrl({ clientId: 'cid', redirectUri: 'https://quack.test/cb', state: 'st' }));
  const scopes = (url.searchParams.get('scope') ?? '').split(' ');
  assert.ok(scopes.includes('https://www.googleapis.com/auth/gmail.settings.basic'));

  const deferred = googleTools({ deferred: true });
  for (const name of ['gmail_list_filters', 'gmail_create_filter', 'gmail_delete_filter']) {
    const tool = deferred.find((t) => t.name === name);
    assert.ok(tool, `expected ${name} in googleTools`);
    assert.equal(tool.deferred, true, `expected ${name} to be deferred`);
  }
  assert.equal(deferred.some((t) => t.name === 'gmail_send'), false, 'gmail_send must not be registered');

  const dir = await mkdtemp(join(tmpdir(), 'quack-google-nosend-'));
  const app = createGoogleApp(makeCtx(join(dir, 'google.sqlite')));
  const appFetch = inProcessFetch((req, res) => app.handle(req, res));
  try {
    const res = await appFetch('http://g.test/gmail/send', {
      method: 'POST',
      body: JSON.stringify({ account: 'me@gmail.com', to: 'a@b.com', subject: 'Hi', body: 'Hello' }),
    });
    assert.equal(res.status, 404);
  } finally {
    await app.stop?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Gmail filter tools list, create, and delete filters behind human approval with readable previews', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-google-filters-'));
  const dbPath = join(dir, 'google.sqlite');
  const seed = openGoogleDb(dbPath);
  seed.upsertAccount({ email: 'me@gmail.com', label: 'personal', scopes: [...GOOGLE_SCOPES], refreshToken: 'rt-1', connectedAt: 1_700_000_000_000 });
  seed.close();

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
    if (url.endsWith('/gmail/v1/users/me/settings/filters') && method === 'GET') {
      return Response.json({ filter: filters });
    }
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

  const app = createGoogleApp(makeCtx(dbPath), { googleFetch: fakeGoogle });
  const appFetch = inProcessFetch((req, res) => app.handle(req, res));

  try {
    const tools = googleTools({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch });
    const byName = (n: string) => tools.find((t) => t.name === n)!;

    // Read-only list works immediately.
    const listed = textOf(await byName('gmail_list_filters').execute({} as never, {} as never, {} as never));
    assert.match(listed, /id=flt-1 \| Match: from:news@blog\.example \| Action: add Label_2; remove INBOX \(archive\)/);

    // Invalid create calls fail before opening an approval card.
    const noCriteria = await byName('gmail_create_filter').execute({ addLabelIds: ['Label_1'] } as never, {} as never, {} as never);
    assert.equal(noCriteria.isError, true);
    assert.match(textOf(noCriteria), /at least one filter criterion/);
    const noAction = await byName('gmail_create_filter').execute({ from: 'billing@vendor.example' } as never, {} as never, {} as never);
    assert.equal(noAction.isError, true);
    assert.match(textOf(noAction), /at least one filter action/);

    // Direct HTTP validation errors map to HTTP 400 rather than 500.
    assert.equal((await appFetch('http://g.test/gmail/filters', { method: 'POST', body: JSON.stringify({ account: 'me@gmail.com', addLabelIds: ['Label_1'] }) })).status, 400);
    assert.equal((await appFetch('http://g.test/gmail/filters', { method: 'POST', body: JSON.stringify({ account: 'me@gmail.com', from: 'a@b.com' }) })).status, 400);

    const faux = fauxProvider({ models: [{ id: 'faux-filters' }] });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('gmail_create_filter', {
        from: 'receipts@shop.example', hasAttachment: true, addLabelIds: ['Label_1'], removeLabelIds: ['INBOX', 'UNREAD'],
      }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('gmail_delete_filter', { filterId: 'flt-1' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Filters updated.'),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const m = faux.getModel();
    const sess = await openSession({
      dir: join(dir, 'sess'),
      models,
      agent: { model: { provider: m.provider, modelId: m.id }, extensions: googleSessionExtensions({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch }) },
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

      const done = await sess.submit('manage filters', 'r-1', true);
      assert.equal(done.status, 'done');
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
    await rm(dir, { recursive: true, force: true });
  }
});

test('Google 403 insufficientPermissions returns clear guidance to reconnect on #/google', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-google-403-'));
  const dbPath = join(dir, 'google.sqlite');
  const seed = openGoogleDb(dbPath);
  seed.upsertAccount({ email: 'me@gmail.com', label: 'personal', scopes: ['https://www.googleapis.com/auth/gmail.modify'], refreshToken: 'rt-1', connectedAt: 1_700_000_000_000 });
  seed.close();

  let callCount = 0;
  const fakeGoogle: typeof fetch = (async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('oauth2.googleapis.com/token')) return Response.json({ access_token: 'at-1', expires_in: 3600 });
    if (url.includes('/settings/filters')) {
      callCount++;
      if (callCount === 1) {
        return Response.json({
          error: {
            code: 403,
            message: 'Request had insufficient authentication scopes.',
            errors: [{ reason: 'insufficientPermissions', message: 'Insufficient Permission' }],
          },
        }, { status: 403 });
      }
      return Response.json({
        error: {
          code: 403,
          message: 'Forbidden',
          details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }],
        },
      }, { status: 403 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const app = createGoogleApp(makeCtx(dbPath), { googleFetch: fakeGoogle });
  const appFetch = inProcessFetch((req, res) => app.handle(req, res));

  try {
    const tools = googleTools({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch });
    const listFilters = tools.find((t) => t.name === 'gmail_list_filters')!;

    // Fan-out read surfaces the reconnect guidance in the account error line.
    const out1 = textOf(await listFilters.execute({} as never, {} as never, {} as never));
    assert.match(out1, /me@gmail\.com/);
    assert.match(out1, /#\/google/);
    assert.match(out1, /Reconnect/i);

    // Direct POST /gmail/filters returns 403 with reconnect guidance on ACCESS_TOKEN_SCOPE_INSUFFICIENT as well.
    const postRes = await appFetch('http://g.test/gmail/filters', {
      method: 'POST',
      body: JSON.stringify({ account: 'me@gmail.com', from: 'a@b.com', removeLabelIds: ['INBOX'] }),
    });
    assert.equal(postRes.status, 403);
    const errBody = (await postRes.json()) as { detail?: string };
    assert.match(errBody.detail ?? '', /#\/google/);
    assert.match(errBody.detail ?? '', /Reconnect/i);
  } finally {
    await app.stop?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test('gmail_list_filters handles HTTP 204 / empty response without throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-google-204-'));
  const dbPath = join(dir, 'google.sqlite');
  const seed = openGoogleDb(dbPath);
  seed.upsertAccount({ email: 'me@gmail.com', label: 'personal', scopes: [...GOOGLE_SCOPES], refreshToken: 'rt-1', connectedAt: 1_700_000_000_000 });
  seed.close();

  const fakeGoogle: typeof fetch = (async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('oauth2.googleapis.com/token')) return Response.json({ access_token: 'at-1', expires_in: 3600 });
    if (url.endsWith('/gmail/v1/users/me/settings/filters')) return new Response(null, { status: 204 });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const app = createGoogleApp(makeCtx(dbPath), { googleFetch: fakeGoogle });
  const appFetch = inProcessFetch((req, res) => app.handle(req, res));

  try {
    const tools = googleTools({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch });
    const listFilters = tools.find((t) => t.name === 'gmail_list_filters')!;
    const out = textOf(await listFilters.execute({} as never, {} as never, {} as never));
    assert.equal(out, 'No Gmail filters found.');
  } finally {
    await app.stop?.();
    await rm(dir, { recursive: true, force: true });
  }
});
