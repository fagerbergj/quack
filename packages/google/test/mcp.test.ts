import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
import { openSession } from '@quack/session';
import { A2UI_SURFACE_KIND, createGoogleApp, openGoogleDb, validateA2uiSurface } from '../src/index.ts';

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
        const waitTrashApproval = async () => {
          const watch = (await sess.harness.watchDoc(Approvals, sess.root.id, ctx))!;
          const pick = () => Object.entries(watch.value?.items ?? {}).find(([, a]) => a.tool === 'gmail_trash' && !a.verdict && !a.withdrawn)?.[0];
          try {
            return await new Promise<string>((resolve) => {
              const hit = pick();
              if (hit) return resolve(hit);
              watch.start(() => { const id = pick(); if (id) resolve(id); return Promise.resolve(); });
            });
          } finally {
            await watch.stop();
          }
        };

        const run = sess.submit('Run my morning briefing and trash m-1', 'r-1', true);
        const approvalId = await waitTrashApproval();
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
    } finally {
      await app.stop?.();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
