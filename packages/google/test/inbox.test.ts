import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Approvals, inProcessFetch, resolveApproval, type Approval, type AppContext } from '@quack/sdk';
import { openSession } from '@quack/session';
import { createGoogleApp, googleSessionExtensions, googleTools, openGoogleDb, parseUnsubscribeHeaders, postOneClickUnsubscribe } from '../src/index.ts';

function makeAppCtx(dbPath: string): AppContext {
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

const textOf = (out: { output?: ReadonlyArray<{ type: string; text?: string }> }) => out.output?.[0]?.text ?? '';

test('parseUnsubscribeHeaders parses RFC 2369 / RFC 8058 headers and ignores unsafe schemes or credentials', () => {
  assert.deepEqual(
    parseUnsubscribeHeaders('<mailto:unsub@shop.example?subject=off>, <https://shop.example/unsub?id=7>', 'List-Unsubscribe=One-Click'),
    { oneClick: true, httpsUrl: 'https://shop.example/unsub?id=7', mailto: 'mailto:unsub@shop.example?subject=off' },
  );
  assert.deepEqual(
    parseUnsubscribeHeaders('<https://shop.example/prefs>', ''),
    { oneClick: false, httpsUrl: 'https://shop.example/prefs' },
  );
  assert.deepEqual(
    parseUnsubscribeHeaders('<mailto:leave@lists.example>', 'List-Unsubscribe=One-Click'),
    { oneClick: false, mailto: 'mailto:leave@lists.example' },
  );
  assert.equal(parseUnsubscribeHeaders('<http://insecure.example/unsub>, <https://user:pass@shop.example/u>'), undefined);
  assert.equal(parseUnsubscribeHeaders(''), undefined);
});

test('postOneClickUnsubscribe sends RFC 8058 form POST and rejects private, loopback, or non-https URLs', async () => {
  const posted: Array<{ url: string; body: string }> = [];
  const res = await postOneClickUnsubscribe('https://lists.example.com/unsub/abc', {
    post: async (url, body) => {
      posted.push({ url: url.href, body });
      return { ok: true, status: 200 };
    },
  });
  assert.deepEqual(res, { ok: true, status: 200 });
  assert.deepEqual(posted, [{ url: 'https://lists.example.com/unsub/abc', body: 'List-Unsubscribe=One-Click' }]);

  for (const bad of [
    'http://lists.example.com/unsub',
    'https://user:pw@lists.example.com/unsub',
    'https://localhost/unsub',
    'https://svc.internal/unsub',
    'https://127.0.0.1/unsub',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/unsub',
    'https://[::1]/unsub',
  ]) {
    await assert.rejects(() => postOneClickUnsubscribe(bad, { post: async () => ({ ok: true, status: 200 }) }));
  }
});

test('inbox tools paginate search, create labels idempotently, batch modify without TRASH/SPAM, and gate only destructive actions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-google-inbox-'));
  const dbPath = join(dir, 'google.sqlite');
  const seed = openGoogleDb(dbPath);
  seed.upsertAccount({ email: 'me@gmail.com', label: 'personal', scopes: ['gmail', 'calendar'], refreshToken: 'rt-1', connectedAt: 1_700_000_000_000 });
  seed.close();

  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  const unsubCalls: Array<{ url: string; body: string }> = [];
  const labels = [
    { id: 'INBOX', name: 'INBOX', type: 'system' },
    { id: 'Label_1', name: 'Receipts', type: 'user' },
  ];

  const fakeGoogle: typeof fetch = (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (url.includes('oauth2.googleapis.com/token')) return Response.json({ access_token: 'at-1', expires_in: 3600 });
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({ method, url, body });

    if (url.includes('/gmail/v1/users/me/messages?')) {
      const sp = new URL(url).searchParams;
      if (sp.get('pageToken') === 'tok-2') return Response.json({ messages: [{ id: 'm-2' }] });
      return Response.json({ messages: [{ id: 'm-1' }], nextPageToken: 'tok-2' });
    }
    if (url.includes('/gmail/v1/users/me/messages/m-1')) {
      return Response.json({
        id: 'm-1', threadId: 'th-1', labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'], snippet: 'Big sale!',
        payload: {
          headers: [
            { name: 'From', value: 'deals@store.example' },
            { name: 'To', value: 'me@gmail.com' },
            { name: 'Subject', value: '50% off today' },
            { name: 'Date', value: 'Mon' },
            { name: 'List-Unsubscribe', value: '<https://store.example/unsub/1>, <mailto:off@store.example>' },
            { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
          ],
        },
      });
    }
    if (url.includes('/gmail/v1/users/me/messages/m-2')) {
      return Response.json({
        id: 'm-2', threadId: 'th-2', labelIds: ['INBOX'], snippet: 'Weekly digest',
        payload: {
          headers: [
            { name: 'From', value: 'news@blog.example' },
            { name: 'To', value: 'me@gmail.com' },
            { name: 'Subject', value: 'Issue 99' },
            { name: 'Date', value: 'Tue' },
            { name: 'List-Unsubscribe', value: '<https://blog.example/preferences>' },
          ],
        },
      });
    }
    if (url.includes('/gmail/v1/users/me/messages/m-3')) {
      return Response.json({
        id: 'm-3', threadId: 'th-3', labelIds: ['INBOX'], snippet: 'Hey friend',
        payload: { headers: [{ name: 'From', value: 'alex@example.com' }, { name: 'Subject', value: 'Coffee?' }] },
      });
    }
    if (url.endsWith('/gmail/v1/users/me/labels') && method === 'GET') return Response.json({ labels });
    if (url.endsWith('/gmail/v1/users/me/labels') && method === 'POST') {
      const created = { id: 'Label_2', name: (body as { name: string }).name, type: 'user' };
      labels.push(created);
      return Response.json(created, { status: 200 });
    }
    if (url.endsWith('/gmail/v1/users/me/messages/batchModify') && method === 'POST') return new Response(null, { status: 204 });
    if (url.endsWith('/gmail/v1/users/me/drafts') && method === 'POST') return Response.json({ id: 'dr-1', message: { id: 'dm-1', threadId: 'th-1' } });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const app = createGoogleApp(makeAppCtx(dbPath), {
    googleFetch: fakeGoogle,
    unsubscribePost: async (url, body) => {
      unsubCalls.push({ url: url.href, body });
      return { ok: true, status: 202 };
    },
  });
  const appFetch = inProcessFetch((req, res) => app.handle(req, res));

  try {
    const tools = googleTools({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch });
    const byName = (n: string) => tools.find((t) => t.name === n)!;

    // 1. Search returns pagination token and List-Unsubscribe hints.
    const page1 = textOf(await byName('gmail_search').execute({ query: 'in:inbox', maxResults: 50 } as never, {} as never, {} as never));
    assert.match(page1, /\[unsub: one-click\]/);
    assert.match(page1, /nextPageToken=tok-2/);
    const page2 = textOf(await byName('gmail_search').execute({ query: 'in:inbox', pageToken: 'tok-2' } as never, {} as never, {} as never));
    assert.match(page2, /\[unsub: link\]/);
    assert.doesNotMatch(page2, /nextPageToken=/);

    // 2. gmail_create_label is idempotent and ungated.
    const existing = textOf(await byName('gmail_create_label').execute({ name: 'receipts' } as never, {} as never, {} as never));
    assert.match(existing, /already exists.*Label_1/i);
    const created = textOf(await byName('gmail_create_label').execute({ name: 'Newsletters' } as never, {} as never, {} as never));
    assert.match(created, /Created label "Newsletters".*Label_2/);

    // 3. gmail_modify_labels supports batch messageIds without approval, and blocks TRASH/SPAM.
    const blocked = await byName('gmail_modify_labels').execute({ messageIds: ['m-1'], addLabels: ['TRASH'] } as never, {} as never, {} as never);
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /gmail_trash/);

    const batchMod = await byName('gmail_modify_labels').execute({ messageIds: ['m-1', 'm-2'], addLabels: ['Label_2'], removeLabels: ['INBOX'] } as never, {} as never, {} as never);
    assert.equal(batchMod.isError, undefined);
    const modCall = requests.find((r) => r.url.endsWith('/batchModify'));
    assert.deepEqual(modCall?.body, { ids: ['m-1', 'm-2'], addLabelIds: ['Label_2'], removeLabelIds: ['INBOX'] });

    // 4. End-to-end session: reversible writes (create_label, modify_labels, create_draft) run without approval;
    //    consequential writes (batch gmail_trash and gmail_unsubscribe) pause for one approval each.
    const faux = fauxProvider({ models: [{ id: 'faux-inbox' }] });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('gmail_create_label', { name: 'Wait' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('gmail_modify_labels', { messageIds: ['m-1', 'm-2'], removeLabels: ['INBOX'] }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('gmail_create_draft', { to: 'alex@example.com', subject: 'Re: Coffee', body: 'Sure!' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('gmail_trash', { messageIds: ['m-1', 'm-2'] }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('gmail_unsubscribe', { messageId: 'm-1' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('gmail_unsubscribe', { messageId: 'm-2' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('gmail_unsubscribe', { messageId: 'm-3' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Triaged.'),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const m = faux.getModel();
    const s = await openSession({
      dir: join(dir, 'sess'),
      models,
      agent: { model: { provider: m.provider, modelId: m.id }, extensions: googleSessionExtensions({ endpoint: { url: 'http://g.test', token: 'tok' }, fetch: appFetch }) },
    });
    const waitForApproval = async () => {
      await s.root.commit(async (tx) => { await tx.doc(Approvals, s.root.id); }, ctx);
      const watch = (await s.harness.watchDoc(Approvals, s.root.id, ctx))!;
      const openOf = () => Object.entries(watch.value?.items ?? {}).filter(([, a]) => !a.verdict && !a.withdrawn).map(([id, a]) => ({ id, ...a }));
      try {
        return await new Promise<Array<Approval & { id: string }>>((resolve) => {
          const hit = openOf();
          if (hit.length) return resolve(hit);
          watch.start(async () => { const rows = openOf(); if (rows.length) resolve(rows); });
        });
      } finally {
        await watch.stop();
      }
    };
    try {
      await s.submit('triage inbox', 'r-1');

      // First approval MUST be gmail_trash (create_label, modify_labels, create_draft ran automatically) with enriched summary & email previews.
      let open = await waitForApproval();
      assert.equal(open[0]!.tool, 'gmail_trash');
      const trashArgs = open[0]!.args as { messageIds: string[]; approvalSummary?: string; preview?: Array<{ title: string; subtitle?: string }> };
      assert.deepEqual(trashArgs.messageIds, ['m-1', 'm-2']);
      assert.equal(trashArgs.approvalSummary, 'Move 2 emails to Trash (me@gmail.com)');
      assert.deepEqual(trashArgs.preview, [
        { title: '50% off today', subtitle: 'deals@store.example' },
        { title: 'Issue 99', subtitle: 'news@blog.example' },
      ]);
      await resolveApproval(s.root, open[0]!.id, { decision: 'approve', by: { kind: 'person', name: 'jason' } }, ctx);

      // Next three approvals are gmail_unsubscribe (one-click, manual link, no header) with enriched sender/target previews.
      const expectedSummaries = [
        'Unsubscribe from deals@store.example (me@gmail.com)',
        'Unsubscribe from news@blog.example (me@gmail.com)',
        'Unsubscribe from alex@example.com (me@gmail.com)',
      ];
      for (const [idx, expectedId] of (['m-1', 'm-2', 'm-3'] as const).entries()) {
        open = await waitForApproval();
        assert.equal(open[0]!.tool, 'gmail_unsubscribe');
        const unsubArgs = open[0]!.args as { messageId: string; approvalSummary?: string; preview?: Array<{ title: string; subtitle?: string }> };
        assert.equal(unsubArgs.messageId, expectedId);
        assert.equal(unsubArgs.approvalSummary, expectedSummaries[idx]);
        if (expectedId === 'm-1') assert.match(unsubArgs.preview?.[0]?.subtitle ?? '', /One-click POST → store\.example/);
        await resolveApproval(s.root, open[0]!.id, { decision: 'approve', by: { kind: 'person', name: 'jason' } }, ctx);
      }

      const done = await s.submit('triage inbox', 'r-1', true);
      assert.equal(done.status, 'done');
      assert.deepEqual(unsubCalls, [{ url: 'https://store.example/unsub/1', body: 'List-Unsubscribe=One-Click' }]);
      assert.ok(requests.some((r) => r.url.endsWith('/batchModify') && JSON.stringify(r.body) === JSON.stringify({ ids: ['m-1', 'm-2'], addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] })));
    } finally {
      await s.close();
    }
  } finally {
    await app.stop?.();
    await rm(dir, { recursive: true, force: true });
  }
});
