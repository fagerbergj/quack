import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Artifacts, latestSealed } from '@quack/sdk';
import { openSession } from '@quack/session';
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_SURFACE_KIND,
  buildA2uiSurface,
  googleSessionExtensions,
  manifest,
  validateA2uiSurface,
} from '../src/index.ts';

const VALID_DASHBOARD = {
  title: 'Morning Email & Calendar',
  components: [
    { id: 'root', component: 'Column', children: ['hdr', 'tabs'] },
    { id: 'hdr', component: 'Text', text: { '@path': '/heading' }, variant: 'body' },
    {
      id: 'tabs',
      component: 'Tabs',
      tabs: [
        { title: 'Calendar', child: 'cal_list' },
        { title: 'Inbox', child: 'mail_list' },
      ],
    },
    { id: 'cal_list', component: 'List', children: { path: '/events', componentId: 'event_card' } },
    { id: 'event_card', component: 'Card', child: 'event_row' },
    { id: 'event_row', component: 'Row', children: ['event_time', 'event_title'] },
    { id: 'event_time', component: 'Text', text: { '@path': 'time' }, variant: 'caption' },
    { id: 'event_title', component: 'Text', text: { '@path': 'title' }, variant: 'body' },
    { id: 'mail_list', component: 'Column', children: ['mail_card'] },
    { id: 'mail_card', component: 'Card', child: 'mail_col' },
    { id: 'mail_col', component: 'Column', children: ['mail_subj', 'mail_actions'] },
    { id: 'mail_subj', component: 'Text', text: 'Flight check-in opens at 4pm' },
    { id: 'mail_actions', component: 'Row', children: ['arch_btn'] },
    {
      id: 'arch_btn',
      component: 'Button',
      child: 'arch_lbl',
      action: { event: { name: 'gmail_archive', context: { account: 'me@gmail.com', threadId: 'th-1' } } },
    },
    { id: 'arch_lbl', component: 'Text', text: 'Archive' },
  ],
  data: {
    heading: '## Thursday, Dec 10',
    events: [{ time: '9:30 AM', title: 'Dentist' }],
  },
};

test('buildA2uiSurface produces a valid A2UI v1.0 envelope and validateA2uiSurface catches protocol, graph, and URL errors', () => {
  const doc = buildA2uiSurface(VALID_DASHBOARD);
  assert.equal(doc.messages[0]?.version, '1.0');
  assert.equal((doc.messages[0] as { createSurface?: { catalogId: string } }).createSurface?.catalogId, A2UI_BASIC_CATALOG_ID);
  assert.deepEqual(validateA2uiSurface(JSON.stringify(doc)), []);

  // Rejects invalid JSON, unknown component, missing root, dangling child ref, and unsafe javascript: URL.
  assert.ok(validateA2uiSurface('{bad').length > 0);
  const badComp = buildA2uiSurface({ title: 'Bad', components: [{ id: 'root', component: 'BogusWidget', text: 'x' }] });
  assert.ok(validateA2uiSurface(JSON.stringify(badComp)).some((p) => /BogusWidget/.test(p)));

  const noRoot = buildA2uiSurface({ title: 'No root', components: [{ id: 'a', component: 'Text', text: 'x' }] });
  assert.ok(validateA2uiSurface(JSON.stringify(noRoot)).some((p) => /root/.test(p)));

  const dangling = buildA2uiSurface({ title: 'Dangling', components: [{ id: 'root', component: 'Column', children: ['ghost'] }] });
  assert.ok(validateA2uiSurface(JSON.stringify(dangling)).some((p) => /ghost/.test(p)));

  const unsafeUrl = buildA2uiSurface({
    title: 'XSS',
    components: [
      { id: 'root', component: 'Button', child: 'lbl', action: { event: { name: 'open_url', context: { url: 'javascript:alert(1)' } } } },
      { id: 'lbl', component: 'Text', text: 'Click' },
    ],
  });
  assert.ok(validateA2uiSurface(JSON.stringify(unsafeUrl)).some((p) => /URL|scheme|javascript/i.test(p)));

  const badAction = buildA2uiSurface({
    title: 'Bad action',
    components: [
      { id: 'root', component: 'Button', child: 'lbl', action: { event: { name: 'delete_everything', context: {} } } },
      { id: 'lbl', component: 'Text', text: 'Oops' },
    ],
  });
  assert.ok(validateA2uiSurface(JSON.stringify(badAction)).some((p) => /unsupported action/i.test(p)));

  const missingCtx = buildA2uiSurface({
    title: 'Missing context',
    components: [
      { id: 'root', component: 'Button', child: 'lbl', action: { event: { name: 'gmail_archive', context: { account: 'me@gmail.com' } } } },
      { id: 'lbl', component: 'Text', text: 'Archive' },
    ],
  });
  assert.ok(validateA2uiSurface(JSON.stringify(missingCtx)).some((p) => /threadId or context\.messageId/.test(p)));

  const boundCtx = buildA2uiSurface({
    title: 'Bound context',
    components: [
      { id: 'root', component: 'Button', child: 'lbl', action: { event: { name: 'gmail_archive', context: { account: { '@path': '/acct' }, threadId: { '@path': '/tid' } } } } },
      { id: 'lbl', component: 'Text', text: 'Archive' },
    ],
    data: { acct: 'me@gmail.com', tid: 'th-1' },
  });
  assert.deepEqual(validateA2uiSurface(JSON.stringify(boundCtx)), []);
});

test('render_ui validates and seals an a2ui.surface artifact in a session without workspace write tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-a2ui-'));
  try {
    const faux = fauxProvider({ models: [{ id: 'faux-a2ui' }] });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('render_ui', { title: 'Broken', components: [{ id: 'only', component: 'Text', text: 'no root' }] }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('render_ui', VALID_DASHBOARD as never), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Dashboard is ready.'),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const m = faux.getModel();
    const sess = await openSession({
      dir,
      models,
      agent: { model: { provider: m.provider, modelId: m.id }, extensions: googleSessionExtensions({ endpoint: { url: 'http://unused.test', token: 'tok' } }) },
    });
    try {
      const res = await sess.submit('Build my morning dashboard', 'r-1', true);
      assert.equal(res.status, 'done');
      const doc = await sess.harness.snapshot(Artifacts, sess.root.id, ctx);
      const sealed = latestSealed(doc, A2UI_SURFACE_KIND.kind);
      assert.ok(sealed, 'expected a sealed a2ui.surface artifact');
      assert.equal(sealed.version, 1, 'invalid first attempt must not seal a version');
      assert.equal(sealed.summary, 'Morning Email & Calendar');
      assert.deepEqual(validateA2uiSurface(sealed.content), []);
    } finally {
      await sess.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('google manifest exposes direct human-triggered gmail modify and trash routes to web pages', () => {
  const paths = manifest.pages?.map((p) => `${p.method} ${String(p.path)}`) ?? [];
  assert.ok(paths.includes('POST /gmail/modify'));
  assert.ok(paths.includes('POST /gmail/trash'));
});
