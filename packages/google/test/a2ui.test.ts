import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { artifactDeliveryExtension, Artifacts, latestSealed } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import {
  A2UI_DASHBOARD_CATALOG_ID,
  A2UI_SURFACE_KIND,
  buildA2uiSurface,
  googleSessionExtensions,
  manifest,
  validateA2uiSurface,
} from '../src/index.ts';
import { openGoogleSession } from './helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const VALID_DASHBOARD = {
  title: 'Morning Email & Calendar',
  components: [
    { id: 'root', component: 'Column', children: ['stats', 'alert', 'tabs'] },
    { id: 'stats', component: 'Grid', columns: 4, children: ['stat_today', 'stat_inbox'] },
    { id: 'stat_today', component: 'StatTile', label: 'Today', value: '1', detail: '6:00 PM Birth class', tone: 'accent' },
    { id: 'stat_inbox', component: 'StatTile', label: 'Inbox', value: '3', detail: '1 needs reply', tone: 'info' },
    { id: 'alert', component: 'Callout', title: 'Date discrepancy', body: 'Email says Tue, calendar says Wed.', tone: 'warning', child: 'alert_btn' },
    { id: 'alert_btn', component: 'Button', child: 'alert_lbl', variant: 'primary', action: { event: { name: 'ask_quack', context: { prompt: 'Check the birth class email thread' } } } },
    { id: 'alert_lbl', component: 'Text', text: 'Investigate' },
    {
      id: 'tabs',
      component: 'Tabs',
      tabs: [
        { title: 'Agenda (1)', child: 'cal_list' },
        { title: 'Inbox (1)', child: 'mail_col' },
      ],
    },
    { id: 'cal_list', component: 'List', children: { path: '/events', componentId: 'event_item' } },
    { id: 'event_item', component: 'EventRow', day: { '@path': 'day' }, time: { '@path': 'time' }, title: { '@path': 'title' }, location: 'Main St', badge: 'Today', tone: 'accent' },
    { id: 'mail_col', component: 'Column', children: ['mail_row', 'skipped'] },
    {
      id: 'mail_row',
      component: 'EmailRow',
      sender: 'Delta Air Lines',
      subject: 'Flight check-in opens at 4pm',
      summary: 'Check in 24 hours before departure.',
      account: 'me@gmail.com',
      threadId: 'th-1',
      badge: 'Travel',
      tone: 'info',
      replyPrompt: 'Draft a follow-up for thread th-1',
    },
    { id: 'skipped', component: 'Details', summary: 'Skipped 4 newsletters', child: 'skipped_txt' },
    { id: 'skipped_txt', component: 'Text', text: 'Medium, Substack, Staples, Chewy', variant: 'caption' },
  ],
  data: {
    events: [{ day: 'Today', time: '9:30 AM', title: 'Dentist' }],
  },
};

test('buildA2uiSurface produces a valid A2UI v1.0 envelope and validateA2uiSurface catches protocol, graph, and URL errors', () => {
  const doc = buildA2uiSurface(VALID_DASHBOARD);
  assert.equal(doc.messages[0]?.version, '1.0');
  assert.equal((doc.messages[0] as { createSurface?: { catalogId: string } }).createSurface?.catalogId, A2UI_DASHBOARD_CATALOG_ID);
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

  // Reports multiple component mistakes in a single pass instead of stopping after the first failure.
  const multiBad = buildA2uiSurface({
    title: 'Multi errors',
    components: [
      { id: 'root', component: 'Column', gap: 8, children: ['bad-id', 'badCard'] },
      { id: 'bad-id', component: 'Text', text: 'hi', style: 'bold' },
      { id: 'badCard', component: 'Card', children: ['bad-id'] },
    ],
  });
  const multiProblems = validateA2uiSurface(JSON.stringify(multiBad));
  assert.ok(multiProblems.some((p) => /gap/.test(p)));
  assert.ok(multiProblems.some((p) => /bad-id/.test(p) && /hyphen/i.test(p)));
  assert.ok(multiProblems.some((p) => /style/.test(p)));
  assert.ok(multiProblems.some((p) => /badCard/.test(p) && /child/.test(p)));
  // Dedupes STRICT_VALIDATION against checkComponentSchema so one bad component is reported once.
  assert.equal(multiProblems.filter((p) => /badCard/.test(p)).length, 1);

  const fnCall = buildA2uiSurface({
    title: 'Function call',
    components: [
      { id: 'root', component: 'Button', child: 'lbl', action: { functionCall: { call: 'openUrl', args: { url: 'https://example.com' } } } },
      { id: 'lbl', component: 'Text', text: 'Open' },
    ],
  });
  assert.ok(validateA2uiSurface(JSON.stringify(fnCall)).some((p) => /functionCall/.test(p)));
});

test('validateA2uiSurface rejects unbounded Callout prose walls and middot-joined StatTile labels', () => {
  const longBody = 'A'.repeat(225);
  const longCallout = buildA2uiSurface({
    title: 'Verbose callout',
    components: [{ id: 'root', component: 'Callout', title: 'Urgent', body: longBody, tone: 'danger' }],
  });
  assert.ok(validateA2uiSurface(JSON.stringify(longCallout)).some((p) => /<= 220 chars/.test(p)));

  const multiParaCallout = buildA2uiSurface({
    title: 'Multi-topic callout',
    components: [{
      id: 'root',
      component: 'Callout',
      title: 'Several issues',
      body: 'Insurance claim due.\n\nCrib delivery tomorrow.',
      tone: 'danger',
    }],
  });
  assert.ok(validateA2uiSurface(JSON.stringify(multiParaCallout)).some((p) => /single-topic note/.test(p)));

  const middotTile = buildA2uiSurface({
    title: 'Middot stat',
    components: [{ id: 'root', component: 'StatTile', label: 'Inbox', value: '5', detail: '2 unread · 1 urgent' }],
  });
  assert.ok(validateA2uiSurface(JSON.stringify(middotTile)).some((p) => /middot/i.test(p)));
});

test('render_ui validates and seals an a2ui.surface artifact in a session without workspace write tools', async () => {
  const sess = await openGoogleSession({
    dir: dirs.make('quack-a2ui-'),
    modelId: 'faux-a2ui',
    responses: [
      fauxAssistantMessage(fauxToolCall('render_ui', { title: 'Broken', components: [{ id: 'only', component: 'Text', text: 'no root' }] }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('render_ui', VALID_DASHBOARD as never), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Dashboard is ready.'),
    ],
    extensions: googleSessionExtensions({ endpoint: { url: 'http://unused.test', token: 'tok' } }),
  });
  try {
    assert.equal((await sess.submit('Build my morning dashboard', 'r-1', true)).status, 'done');
    const sealed = latestSealed(await sess.harness.snapshot(Artifacts, sess.root.id, ctx), A2UI_SURFACE_KIND.kind);
    assert.ok(sealed, 'expected a sealed a2ui.surface artifact');
    assert.equal(sealed.version, 1, 'invalid first attempt must not seal a version');
    assert.equal(sealed.summary, 'Morning Email & Calendar');
    assert.deepEqual(validateA2uiSurface(sealed.content), []);
  } finally {
    await sess.close();
  }
});

test('deliver_artifact and artifact_schema seal an a2ui.surface artifact via A2UI_SURFACE_KIND', async () => {
  const sess = await openGoogleSession({
    dir: dirs.make('quack-a2ui-deliver-'),
    modelId: 'faux-a2ui',
    responses: [
      fauxAssistantMessage(fauxToolCall('artifact_schema', { type: A2UI_SURFACE_KIND.kind }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('deliver_artifact', { type: A2UI_SURFACE_KIND.kind, content: VALID_DASHBOARD as never }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Delivered dashboard.'),
    ],
    extensions: [artifactDeliveryExtension([A2UI_SURFACE_KIND])],
  });
  try {
    assert.equal((await sess.submit('Deliver morning dashboard', 'r-1', true)).status, 'done');
    const sealed = latestSealed(await sess.harness.snapshot(Artifacts, sess.root.id, ctx), A2UI_SURFACE_KIND.kind);
    assert.ok(sealed);
    assert.equal(sealed.summary, 'Morning Email & Calendar');
    assert.deepEqual(validateA2uiSurface(sealed.content), []);
  } finally {
    await sess.close();
  }
});

test('google manifest exposes direct human-triggered gmail modify and trash routes to web pages', () => {
  const paths = manifest.pages?.map((p) => `${p.method} ${String(p.path)}`) ?? [];
  assert.ok(paths.includes('POST /gmail/modify'));
  assert.ok(paths.includes('POST /gmail/trash'));
});
