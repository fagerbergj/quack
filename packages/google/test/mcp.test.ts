import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import {
  Approvals,
  artifactDeliveryExtension,
  Artifacts,
  createMcpClient,
  inProcessFetch,
  latestSealed,
  mcpExtension,
  parseSkillMarkdown,
  resolveApproval,
  skillsExtension,
} from '@quack/sdk';
import { buildEvidence, codeResults, score } from '@quack/judge';
import { openSession } from '@quack/session';
import { A2UI_SURFACE_KIND, a2uiDeclaration, a2uiRubric, buildA2uiSurface, createGoogleApp, googleEvalAdapter, googleEvalService, googleSessionExtensions, googleTools, openGoogleDb, validateA2uiSurface } from '../src/index.ts';

async function waitForPendingApproval(
  sess: Awaited<ReturnType<typeof openSession>>,
  tool: string,
): Promise<[string, { args: Record<string, unknown> }]> {
  const watch = (await sess.harness.watchDoc(Approvals, sess.root.id, ctx))!;
  const pick = () => Object.entries(watch.value?.items ?? {}).find(([, a]) => a.tool === tool && !a.verdict && !a.withdrawn);
  try {
    return await new Promise<[string, { args: Record<string, unknown> }]>((resolve) => {
      const hit = pick();
      if (hit) return resolve([hit[0], hit[1] as unknown as { args: Record<string, unknown> }]);
      watch.start(() => {
        const found = pick();
        if (found) resolve([found[0], found[1] as unknown as { args: Record<string, unknown> }]);
        return Promise.resolve();
      });
    });
  } finally {
    await watch.stop();
  }
}

test('Google app exposes /mcp and drives deferred MCP + load_skill + gated approval + deliver_artifact end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-google-mcp-'));
  try {
    const dbPath = join(dir, 'google.sqlite');
    const seed = openGoogleDb(dbPath);
    seed.upsertAccount({ email: 'me@gmail.com', label: 'personal', scopes: ['gmail', 'calendar'], refreshToken: 'rt-1', connectedAt: 1_700_000_000_000 });
    seed.close();

    let trashed = false;
    const upstreamFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'at-1', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/messages/m-1/trash')) {
        trashed = true;
        return new Response(JSON.stringify({ id: 'm-1', labelIds: ['TRASH'] }), { status: 200 });
      }
      if (url.includes('/messages/m-1')) {
        return new Response(JSON.stringify({
          id: 'm-1',
          threadId: 'th-1',
          labelIds: ['INBOX', 'UNREAD'],
          snippet: 'Lunch at noon?',
          payload: { headers: [{ name: 'From', value: 'alex@example.com' }, { name: 'Subject', value: 'Lunch' }, { name: 'Date', value: 'Fri, 11 Dec 2026 09:00:00 -0500' }] },
        }), { status: 200 });
      }
      if (url.includes('/gmail/v1/users/me/messages')) {
        return new Response(JSON.stringify({ messages: [{ id: 'm-1', threadId: 'th-1' }] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const app = createGoogleApp(
      {
        settings: {},
        dbPath,
        distributorUrl: 'http://dist.test',
        fetch: upstreamFetch,
        peerFetch: () => upstreamFetch,
        deployment: {},
        env: { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csec' },
        subscribe: () => () => {},
      } as never,
      { googleFetch: upstreamFetch },
    );

    try {
      const appFetch = inProcessFetch((req, res) => app.handle(req, res));
      const client = createMcpClient({ url: 'http://dist.test/mcp', fetch: appFetch });
      const listed = await client.listTools();
      assert.ok(listed.some((t) => t.name === 'gmail_search' && t.annotations?.readOnlyHint === true));
      assert.ok(listed.some((t) => t.name === 'gmail_trash' && t.annotations?.destructiveHint === true));

      const googleMcp = await mcpExtension({ name: 'google', url: 'http://dist.test/mcp', fetch: appFetch, deferred: true });
      const briefingSkill = parseSkillMarkdown(
        `---\nname: daily-briefing\ndescription: Morning briefing.\ntools: [gmail_search, deliver_artifact]\n---\nSearch unread mail and deliver a2ui.surface.`,
        'daily-briefing/SKILL.md',
      );

      const faux = fauxProvider({ models: [{ id: 'faux-mcp' }] });
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall('load_skill', { name: 'daily-briefing' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage(fauxToolCall('gmail_search', { query: 'is:unread' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage(fauxToolCall('tool_search', { query: 'trash gmail message' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage(fauxToolCall('gmail_trash', { account: 'me@gmail.com', messageId: 'm-1' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage(fauxToolCall('deliver_artifact', {
          type: 'a2ui.surface',
          content: { title: 'Morning Brief', components: [{ id: 'root', component: 'Text', text: '1 unread email' }] },
        }), { stopReason: 'toolUse' }),
        fauxAssistantMessage('Done!'),
      ]);

      const models = createModels();
      models.setProvider(faux.provider);
      const m = faux.getModel();

      const sess = await openSession({
        dir: join(dir, 'sess'),
        models,
        agent: {
          model: { provider: m.provider, modelId: m.id },
          extensions: [
            googleMcp,
            createToolSearchExtension(),
            skillsExtension([briefingSkill]),
            artifactDeliveryExtension([A2UI_SURFACE_KIND]),
          ],
        },
      });
      try {
        await sess.root.commit(async (tx) => { await tx.doc(Approvals, sess.root.id); }, ctx);
        const run = sess.submit('Run my morning briefing and trash m-1', 'r-1', true);
        const [approvalId] = await waitForPendingApproval(sess, 'gmail_trash');
        assert.equal(trashed, false, 'gmail_trash must not run before approval');
        assert.equal(await resolveApproval(sess.root, approvalId, { decision: 'approve', by: { kind: 'person', name: 'jason' } }, ctx), true);

        const res = await run;
        assert.equal(res.status, 'done');
        assert.equal(trashed, true);

        const sealed = latestSealed(await sess.harness.snapshot(Artifacts, sess.root.id, ctx), A2UI_SURFACE_KIND.kind);
        assert.ok(sealed);
        assert.equal(sealed.summary, 'Morning Brief');
        assert.deepEqual(validateA2uiSurface(sealed.content), []);
      } finally {
        await sess.close();
      }

      // Exercise googleSessionExtensions({ deferred: true }) directly (the shipped quack v15 path).
      trashed = false;
      const authHeaders: string[] = [];
      const authFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        if (h.has('authorization')) authHeaders.push(h.get('authorization')!);
        return appFetch(input, init);
      }) as typeof fetch;

      const faux2 = fauxProvider({ models: [{ id: 'faux-quack-google' }] });
      faux2.setResponses([
        fauxAssistantMessage(fauxToolCall('tool_search', { query: 'gmail search trash' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage(fauxToolCall('gmail_search', { query: 'is:unread' }), { stopReason: 'toolUse' }),
        // Omit account so resolveWriteAccount resolves the single connected account before opening the approval.
        fauxAssistantMessage(fauxToolCall('gmail_trash', { messageId: 'm-1' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage('Trashed via deferred googleTools.'),
      ]);
      const models2 = createModels();
      models2.setProvider(faux2.provider);
      const m2 = faux2.getModel();

      const sess2 = await openSession({
        dir: join(dir, 'sess-deferred'),
        models: models2,
        agent: {
          model: { provider: m2.provider, modelId: m2.id },
          extensions: [
            ...googleSessionExtensions({ deferred: true, endpoint: { url: 'http://g.test', token: 'tok-quack' }, fetch: authFetch }),
            createToolSearchExtension(),
          ],
        },
      });
      try {
        await sess2.root.commit(async (tx) => { await tx.doc(Approvals, sess2.root.id); }, ctx);
        const run2 = sess2.submit('Search unread and trash m-1', 'r-2', true);
        const [approvalId2, ask2] = await waitForPendingApproval(sess2, 'gmail_trash');
        assert.equal(ask2.args.account, 'me@gmail.com', 'resolveWriteAccount must fill concrete account before approval');
        assert.equal(await resolveApproval(sess2.root, approvalId2, { decision: 'approve', by: { kind: 'person', name: 'jason' } }, ctx), true);
        assert.equal((await run2).status, 'done');
        assert.equal(trashed, true);
        assert.ok(authHeaders.includes('Bearer tok-quack'));
      } finally {
        await sess2.close();
      }

      // All Google tools (including render_ui) are deferred when deferred: true is set.
      const deferredTools = googleTools({ deferred: true });
      assert.ok(deferredTools.some((t) => t.name === 'render_ui'));
      assert.ok(deferredTools.every((t) => t.deferred === true), 'every Google tool including render_ui must be deferred');
    } finally {
      await app.stop?.();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('googleEvalService serves pinned fixture over /apps/google/mcp and a2uiRubric scores surfaces', async () => {
  const svc = await googleEvalService({
    accounts: [{ email: 'jason@gmail.com', label: 'personal', isDefault: true, scopes: [], connectedAt: 0 }],
    messages: [{ account: 'jason@gmail.com', id: 'm1', threadId: 't1', from: 'Alex', subject: 'Invoice due', date: '2026-12-12', snippet: 'Please pay by Friday', unread: true }],
    events: [{ account: 'jason@gmail.com', calendarId: 'primary', id: 'e1', summary: 'Dentist', start: '2026-12-12T15:00:00Z', end: '2026-12-12T16:00:00Z', attendees: [] }],
  });
  try {
    const token = (await readFile(svc.env.QUACK_LAUNCH_TOKEN_FILE, 'utf8')).trim();
    const client = createMcpClient({ url: `${svc.env.QUACK_SESSION_LISTENER_URL}/apps/google/mcp`, token });
    const eventsRes = await client.callTool('calendar_events', {});
    assert.equal(eventsRes.isError, false);
    assert.match(eventsRes.text, /Dentist/);
    const mailRes = await client.callTool('gmail_search', { query: 'is:unread' });
    assert.match(mailRes.text, /Invoice due/);
    const listFiltersRes = await client.callTool('gmail_list_filters', {});
    assert.equal(listFiltersRes.isError, false);
    assert.match(listFiltersRes.text, /No Gmail filters found/);
    const createFilterRes = await client.callTool('gmail_create_filter', { from: 'news@example.com', removeLabelIds: ['INBOX'] });
    assert.equal(createFilterRes.isError, false);
    assert.match(createFilterRes.text, /Created Gmail filter flt-1.*from:news@example\.com/);
    const createLabelRes = await client.callTool('gmail_create_label', { name: 'Receipts' });
    assert.equal(createLabelRes.isError, false);
    assert.match(createLabelRes.text, /Created label "Receipts"/);

    const goodSurface = JSON.stringify(buildA2uiSurface({
      title: 'Morning Briefing',
      components: [
        { id: 'root', component: 'Column', children: ['stats', 'ev1', 'm1'] },
        { id: 'stats', component: 'StatTile', label: 'Events', value: '1', tone: 'accent' },
        { id: 'ev1', component: 'EventRow', day: 'Today', time: '3:00 PM', title: 'Dentist' },
        { id: 'm1', component: 'EmailRow', sender: 'Alex', subject: 'Invoice due', account: 'jason@gmail.com', threadId: 't1' },
      ],
    }));
    const inputs = await googleEvalAdapter.judge!.inputs({ docs: {}, artifacts: {} }, goodSurface);
    const { evidence } = buildEvidence(a2uiDeclaration, inputs);
    const res = score(a2uiRubric, codeResults(a2uiRubric, goodSurface, evidence));
    assert.equal(res.gatesFailed.length, 0);
    assert.equal(res.score, 1);

    const badRes = score(a2uiRubric, codeResults(a2uiRubric, '{"bad":true}', evidence));
    assert.ok(badRes.gatesFailed.includes('structure.valid_a2ui'));
  } finally {
    await svc.close();
  }
});
