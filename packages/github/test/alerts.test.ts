import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { createAutoApprover, registerAutoApprover, serveApp } from '@quack/sdk';
import { openSession } from '@quack/session';
import { GithubError, type GithubApp } from '../src/app.ts';
import { createGithubService, githubSessionExtensions } from '../src/index.ts';
import { answerApproval, cleanup, remotes, sh, tmp } from './fixtures.ts';

const cleanups: Array<() => void> = [];
after(async () => { for (const fn of cleanups.reverse()) fn(); await cleanup(); });

const SAMPLE_ALERT = {
  number: 21,
  state: 'open',
  html_url: 'https://github.com/acme/widgets/security/dependabot/21',
  dependency: { package: { name: 'zod', ecosystem: 'npm' }, manifest_path: 'package-lock.json', scope: 'runtime' },
  security_advisory: { ghsa_id: 'GHSA-1111-2222-3333', cve_id: 'CVE-2026-0001', severity: 'high', summary: 'Zod memory exhaustion' },
  security_vulnerability: { severity: 'high', vulnerable_version_range: '< 4.6.6', first_patched_version: { identifier: '4.6.6' } },
};

const OPEN_PULLS = [
  { number: 99, title: 'chore(deps): bump foo from 1.0.0 to 1.0.1', user: { login: 'dependabot[bot]' }, head: { ref: 'dependabot/npm_and_yarn/foo-1.0.1' }, html_url: 'https://github.com/acme/widgets/pull/99' },
  { number: 100, title: 'feat: human pr', user: { login: 'jason' }, head: { ref: 'feat/human' }, html_url: 'https://github.com/acme/widgets/pull/100' },
];

async function startService(opts: { denyAlerts?: boolean; pulls?: unknown[]; baseRef?: string; paginate?: boolean } = {}) {
  const dismissed: Array<{ number: number; body: Record<string, unknown> }> = [];
  const openedPrs: Array<Record<string, unknown>> = [];
  const issueComments: Array<string> = [];
  const app: GithubApp = {
    slug: async () => 'quack-app',
    tokenFor: async () => 'ghs_tok',
    listInstallationRepos: async () => [],
    asApp: async () => ({ status: 200, json: {}, link: '' }),
    credentialFor: async () => ({ token: 'ghs_tok', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    asInstallation: async (_owner, _repo, method, path, body) => {
      if (opts.denyAlerts && path.includes('/dependabot/alerts')) throw new GithubError(403, 'Resource not accessible by integration');
      if (method === 'GET' && path.startsWith('/repos/acme/widgets/dependabot/alerts?')) {
        if (opts.paginate && !path.includes('after=p2')) {
          return { status: 200, json: [SAMPLE_ALERT], link: '<https://api.github.com/repos/acme/widgets/dependabot/alerts?state=open&per_page=100&after=p2>; rel="next"' };
        }
        return { status: 200, json: opts.paginate ? [{ ...SAMPLE_ALERT, number: 22 }] : [SAMPLE_ALERT], link: '' };
      }
      if (method === 'GET' && path === '/repos/acme/widgets/dependabot/alerts/21') return { status: 200, json: SAMPLE_ALERT, link: '' };
      if (method === 'PATCH' && path === '/repos/acme/widgets/dependabot/alerts/21') {
        dismissed.push({ number: 21, body: body as Record<string, unknown> });
        return { status: 200, json: { ...SAMPLE_ALERT, ...(body as Record<string, unknown>) }, link: '' };
      }
      if (method === 'GET' && path.startsWith('/repos/acme/widgets/pulls?')) {
        if (opts.paginate && !path.includes('page=2')) {
          return { status: 200, json: opts.pulls ?? OPEN_PULLS, link: '<https://api.github.com/repos/acme/widgets/pulls?state=open&per_page=100&page=2>; rel="next"' };
        }
        const page2 = [{ number: 101, title: 'chore(deps): bump zod', user: { login: 'dependabot[bot]' }, head: { ref: 'dependabot/npm/zod' }, html_url: 'https://github.com/acme/widgets/pull/101' }];
        return { status: 200, json: opts.paginate ? page2 : (opts.pulls ?? OPEN_PULLS), link: '' };
      }
      if (method === 'GET' && path === '/repos/acme/widgets') return { status: 200, json: { default_branch: opts.baseRef ?? 'main' }, link: '' };
      if (method === 'POST' && path === '/repos/acme/widgets/pulls') {
        openedPrs.push(body as Record<string, unknown>);
        return { status: 201, json: { number: 105, html_url: 'https://github.com/acme/widgets/pull/105' }, link: '' };
      }
      if (method === 'POST' && path.endsWith('/comments')) {
        issueComments.push(path);
        return { status: 201, json: { id: 1, html_url: 'https://github.com/acme/widgets/issues/21#issuecomment-1' }, link: '' };
      }
      throw new GithubError(404, `unhandled ${method} ${path}`);
    },
  };
  const service = createGithubService(app, { webhookSecret: 'sec', distributorUrl: 'http://distributor', statesFile: join(await tmp(), 'states.json') });
  const srv = serveApp(service).listen(0, '127.0.0.1');
  await new Promise<void>((r) => { srv.once('listening', () => r()); });
  cleanups.push(() => { srv.close(); service.stop(); });
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, dismissed, openedPrs, issueComments };
}

const call = (name: string, args: Record<string, unknown> = {}) => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' });
const record = (seen: string[], next: () => ReturnType<typeof fauxAssistantMessage>) => (c: { messages: unknown[] }) => (seen.push(JSON.stringify(c.messages.at(-1))), next());

test('dependabot alerts service routes list, fetch, validate dismissals, and propagate 403', async () => {
  const { url, dismissed } = await startService();
  const headers = { authorization: 'Bearer svc', 'content-type': 'application/json' };

  const listRes = await fetch(`${url}/dependabot-alerts/acme/widgets`, { headers });
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { alerts: Array<{ number: number; package: string }>; dependabotPulls: Array<{ number: number }> };
  assert.equal(listBody.alerts.length, 1);
  assert.equal(listBody.alerts[0]!.number, 21);
  assert.equal(listBody.alerts[0]!.package, 'zod');
  assert.deepEqual(listBody.dependabotPulls.map((p) => p.number), [99]);

  const oneRes = await fetch(`${url}/dependabot-alerts/acme/widgets/21`, { headers });
  assert.equal(oneRes.status, 200);
  const oneBody = (await oneRes.json()) as { alert: { number: number; patchedVersion: string }; baseRef: string; dependabotPulls: Array<{ number: number }> };
  assert.equal(oneBody.alert.number, 21);
  assert.equal(oneBody.alert.patchedVersion, '4.6.6');
  assert.equal(oneBody.baseRef, 'main');
  assert.equal(oneBody.dependabotPulls.length, 1);

  // Rejects invalid reason, extra fields, empty comment, and >280-char comment.
  assert.equal((await fetch(`${url}/dependabot-alerts/acme/widgets/21`, { method: 'PATCH', headers, body: JSON.stringify({ state: 'dismissed', dismissed_reason: 'bogus', dismissed_comment: 'ok' }) })).status, 400);
  assert.equal((await fetch(`${url}/dependabot-alerts/acme/widgets/21`, { method: 'PATCH', headers, body: JSON.stringify({ state: 'dismissed', dismissed_reason: 'tolerable_risk', dismissed_comment: 'a'.repeat(281) }) })).status, 400);
  assert.equal((await fetch(`${url}/dependabot-alerts/acme/widgets/21`, { method: 'PATCH', headers, body: JSON.stringify({ state: 'dismissed', dismissed_reason: 'tolerable_risk', dismissed_comment: 'ok', extra: 1 }) })).status, 400);

  // Accepts valid dismissal and forwards it to GitHub.
  const okRes = await fetch(`${url}/dependabot-alerts/acme/widgets/21`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ state: 'dismissed', dismissed_reason: 'tolerable_risk', dismissed_comment: 'Internal only.' }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(dismissed, [{ number: 21, body: { state: 'dismissed', dismissed_reason: 'tolerable_risk', dismissed_comment: 'Internal only.' } }]);

  // Follows Link rel="next" across pages for both alerts and open Dependabot PRs.
  const paged = await startService({ paginate: true });
  const pagedBody = (await (await fetch(`${paged.url}/dependabot-alerts/acme/widgets`, { headers })).json()) as { alerts: Array<{ number: number }>; dependabotPulls: Array<{ number: number }> };
  assert.deepEqual(pagedBody.alerts.map((a) => a.number), [21, 22]);
  assert.deepEqual(pagedBody.dependabotPulls.map((p) => p.number), [99, 101]);

  // Propagates 403 when the GitHub App lacks Dependabot alerts permission.
  const denied = await startService({ denyAlerts: true });
  assert.equal((await fetch(`${denied.url}/dependabot-alerts/acme/widgets`, { headers })).status, 403);
});

test('dependabot_alerts checks out quack/alert-<n>-<pkg> and deliver opens a PR without Closes #N', async () => {
  const { base } = await remotes();
  const bare = join(fileURLToPath(base), 'acme/widgets.git');
  const { url, openedPrs, issueComments } = await startService();
  const seen: string[] = [];
  let workspace = '';
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  const steps: FauxResponseStep[] = [
    call('dependabot_alerts', { repository: 'acme/widgets', checkout: true }),
    record(seen, () => call('dependabot_alerts', { repository: 'acme/widgets', number: 21, checkout: true })),
    async () => {
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, 'artifacts', 'plan.md'), '# Plan\n\n## Goal\nPatch zod.\n\n## Approach\nUpdate `app.ts`.\n\n## Files & Changes\n- `app.ts`: update export.\n\n## Verification\nRun `node app.ts`.\n');
      return call('submit_plan');
    },
    async () => {
      const repo = join(workspace, 'repo');
      await writeFile(join(repo, 'app.ts'), 'export const a = 2;\n');
      sh(repo, 'commit', '-qam', 'fix(deps): patch zod transitive dep');
      await writeFile(join(workspace, 'artifacts', 'pr.md'), '# fix(deps): patch zod transitive dep\n\nWhat: patched zod.\nWhy: Dependabot alert #21.\nVerified: node app.ts.\n');
      return call('deliver');
    },
    record(seen, () => fauxAssistantMessage('Opened PR.')),
  ];
  faux.setResponses(steps);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...githubSessionExtensions({ serviceUrl: url, serviceToken: 'svc', gitBaseUrl: base })] },
  });
  workspace = session.workspace;
  const run = session.submit('Triage alert 21', 'al-1', true);
  // First approval is the plan seal gate; verify postPlanGate never comments on issue #21.
  await answerApproval(session, 'approve');
  assert.deepEqual(issueComments, []);
  const pending = await answerApproval(session, 'approve');
  assert.match((pending.args as Record<string, string>).summary, /Dependabot alert #21/);
  assert.equal((await run).status, 'done');
  assert.match(seen[0]!, /checkout: true requires a specific alert number/);
  assert.equal(sh(join(workspace, 'repo'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'quack/alert-21-zod');
  assert.equal(sh(bare, 'rev-parse', 'refs/heads/quack/alert-21-zod'), sh(join(workspace, 'repo'), 'rev-parse', 'HEAD'));
  assert.equal(openedPrs.length, 1);
  assert.doesNotMatch(String(openedPrs[0]!.body), /Closes #21/);
  assert.match(String(openedPrs[0]!.body), /Dependabot alert #21/);
  await session.close();
});

test('dismiss_dependabot_alert validates comment length before gating and always requires human approval even in auto mode', async () => {
  const { url, dismissed } = await startService();
  const seen: string[] = [];
  let autoCalled = false;
  const unregister = registerAutoApprover(createAutoApprover({
    isEnabled: () => true,
    resolver: { id: 'clef/clef', resolve: async () => { autoCalled = true; return { choice: 'approve', confidence: 0.99, reason: 'auto' }; } },
  }));
  try {
    const faux = fauxProvider({ models: [{ id: 'worker' }] });
    faux.setResponses([
      call('dismiss_dependabot_alert', { repository: 'acme/widgets', number: 21, reason: 'tolerable_risk', comment: 'x'.repeat(281), summary: 'Too long' }),
      record(seen, () => call('dismiss_dependabot_alert', { repository: 'acme/widgets', number: 21, reason: 'tolerable_risk', comment: 'Only validates internal A2UI cards.', summary: 'Dismiss alert #21 (zod@3.25.76 under @a2ui)' })),
      record(seen, () => fauxAssistantMessage('Dismissed.')),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const m = faux.getModel();
    const session = await openSession({
      dir: await tmp(),
      models,
      agent: { model: { provider: m.provider, modelId: m.id }, extensions: githubSessionExtensions({ serviceUrl: url, serviceToken: 'svc' }) },
    });
    const run = session.submit('Dismiss alert 21', 'al-2', true);
    const pending = await answerApproval(session, 'approve');
    assert.equal(pending.tool, 'dismiss_dependabot_alert');
    const pendingArgs = pending.args as { approvalSummary?: string; preview?: unknown };
    assert.match(String(pendingArgs.approvalSummary), /^Dismiss Dependabot alert #21 \(tolerable risk\) on acme\/widgets$/);
    assert.deepEqual(pendingArgs.preview, [{ title: 'GitHub dismissal comment', subtitle: 'Only validates internal A2UI cards.' }]);
    assert.equal(autoCalled, false, 'auto-approver must never auto-dismiss a Dependabot alert');
    assert.equal((await run).status, 'done');
    assert.match(seen[0]!, /280/);
    assert.match(seen[1]!, /Dismissed Dependabot alert #21/);
    assert.equal(dismissed.length, 1);
    await session.close();
  } finally {
    unregister();
  }
});
