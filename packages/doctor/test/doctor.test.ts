import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { inProcessFetch, type AppContext, type DomainEvent } from '@quack/sdk';
import { createDoctorApp } from '../src/app.ts';
import { classifyAudience, classifyError, extractDiagnostics, fingerprintError } from '../src/classify.ts';
import { openDoctorDb } from '../src/db.ts';
import { manifest } from '../src/manifest.ts';
import { runProbes } from '../src/probes.ts';
import { doctorReportKind } from '../src/report.ts';

test('classifyError and fingerprintError group volatile error messages into stable fingerprints', () => {
  const c1 = classifyError('web_search', 'Exa API returned 402 Payment Required (req_id=a1b2c3d4-1234-5678-90ab-cdef12345678) at 2026-12-22T10:01:02Z');
  const c2 = classifyError('web_search', 'Exa API returned 402 Payment Required (req_id=ffffffff-aaaa-bbbb-cccc-111122223333) at 2026-12-22T15:30:00Z');
  assert.equal(c1.category, 'quota');
  assert.equal(c1.severity, 'critical');
  assert.equal(fingerprintError(c1.category, 'web_search', 'Exa API returned 402 Payment Required (req_id=a1b2c3d4-1234-5678-90ab-cdef12345678) at 2026-12-22T10:01:02Z'),
    fingerprintError(c2.category, 'web_search', 'Exa API returned 402 Payment Required (req_id=ffffffff-aaaa-bbbb-cccc-111122223333) at 2026-12-22T15:30:00Z'));

  assert.equal(classifyError('gmail_search', '401 Unauthorized: invalid_grant token has been expired').category, 'auth');
  assert.equal(classifyError('gmail_search', '401 Unauthorized: invalid_grant token has been expired').severity, 'critical');
  assert.equal(classifyError('github', 'HTTP 403 Forbidden: token lacks permission').category, 'auth');
  assert.equal(classifyError('web_fetch', 'fetch failed: connect ECONNREFUSED 10.213.0.3:3128').category, 'connection');
  assert.equal(classifyError('bash', "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@quack/sdk' in repo/node_modules").category, 'sandbox_env');
  assert.equal(classifyError('bash', "EACCES: permission denied, open '/etc/hosts'").category, 'sandbox_env');
  assert.equal(classifyError('model', 'Compaction failed: Summarization hit the token limit').category, 'model_fault');
});

test('extractDiagnostics catches silent successes, failed steps, judge outages, and repeated tool failures', () => {
  const res = extractDiagnostics({
    session: { key: 'research:silent-1', agent: 'quack', title: 'Silent test', lastActivity: '2026-12-22T12:00:00Z' },
    transcript: [
      { kind: 'pi.tool-result', ts: 1700000001000, model: [{ role: 'toolResult', toolName: 'web_search', isError: true, content: [{ type: 'text', text: 'Exa 402 Payment Required: insufficient credits' }] }] },
      { kind: 'pi.tool-result', ts: 1700000002000, model: [{ role: 'toolResult', toolName: 'bash', isError: true, content: [{ type: 'text', text: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'react' imported from /session/repo/index.ts" }] }] },
      { kind: 'pi.tool-result', ts: 1700000002500, model: [{ role: 'toolResult', toolName: 'read', isError: false, content: [{ type: 'text', text: 'if (res.status === 401 || res.status === 402) return "error";' }] }] },
      { kind: 'pi.tool-result', ts: 1700000003000, model: [{ role: 'toolResult', toolName: 'web_fetch', isError: true, content: [{ type: 'text', text: 'HTTP 502 Bad Gateway' }] }] },
      { kind: 'pi.tool-result', ts: 1700000004000, model: [{ role: 'toolResult', toolName: 'web_fetch', isError: true, content: [{ type: 'text', text: 'HTTP 502 Bad Gateway' }] }] },
      { kind: 'pi.tool-result', ts: 1700000005000, model: [{ role: 'toolResult', toolName: 'web_fetch', isError: true, content: [{ type: 'text', text: 'HTTP 502 Bad Gateway' }] }] },
    ],
    artifacts: [
      { kind: 'research.report', version: 1, content: 'report', sealedAt: 1700000006000, verdict: { passed: false, limitReached: true, gatesFailed: ['grounding'], undecided: ['c1'] } },
    ],
  }, { outcome: 'succeeded', failedSteps: [{ step: 'model', error: 'Compaction failed: token limit' }] });

  assert.equal(res.silentSuccess, true);
  assert.ok(res.events.some((e) => e.category === 'quota' && e.tool === 'web_search'));
  assert.ok(res.events.some((e) => e.category === 'sandbox_env' && e.tool === 'bash'));
  assert.ok(!res.events.some((e) => e.tool === 'read'), 'non-error tool outputs must never false-positive as incidents');
  assert.ok(res.events.some((e) => e.category === 'connection' && e.tool === 'web_fetch'));
  assert.ok(res.events.some((e) => e.category === 'loop_guard' && e.tool === 'web_fetch'));
  assert.ok(res.events.some((e) => e.category === 'judge_outage'));
  assert.ok(res.events.some((e) => e.category === 'tool_error' && e.title === 'judge:research.report: Revision limit reached'));
  assert.ok(res.events.some((e) => e.category === 'model_fault'));
});

test('openDoctorDb deduplicates incidents, tracks silent successes, and reopens resolved incidents on recurrence', () => {
  const db = openDoctorDb(':memory:');
  try {
    const r1 = db.recordSessionScan({
      sessionKey: 's:1', contentHash: 'h1', outcome: 'succeeded', silentSuccess: true, scannedAt: 1000,
      events: [{ fingerprint: 'fp_exa', category: 'quota', severity: 'critical', tool: 'web_search', title: 'Exa quota', excerpt: '402 Payment Required', seenAt: 1000 }],
    });
    assert.deepEqual(r1.newCritical, ['fp_exa']);

    // Second session with same fingerprint increments count/session_count without re-flagging as newCritical.
    const r2 = db.recordSessionScan({
      sessionKey: 's:2', contentHash: 'h2', outcome: 'failed', silentSuccess: false, scannedAt: 2000,
      events: [{ fingerprint: 'fp_exa', category: 'quota', severity: 'critical', tool: 'web_search', title: 'Exa quota', excerpt: '402 Payment Required', seenAt: 2000 }],
    });
    assert.deepEqual(r2.newCritical, []);
    const inc = db.getIncident('fp_exa')!;
    assert.equal(inc.count, 2);
    assert.equal(inc.sessionCount, 2);
    assert.equal(inc.silentSuccessCount, 1);

    // Resolve it, then verify a newer occurrence reopens it and flags newCritical again.
    assert.equal(db.ackIncident('fp_exa', 'resolved', 'topped off balance', 3000), true);
    assert.equal(db.getIncident('fp_exa')!.status, 'resolved');

    const r3 = db.recordSessionScan({
      sessionKey: 's:3', contentHash: 'h3', outcome: 'failed', silentSuccess: false, scannedAt: 4000,
      events: [{ fingerprint: 'fp_exa', category: 'quota', severity: 'critical', tool: 'web_search', title: 'Exa quota', excerpt: '402 Payment Required', seenAt: 4000 }],
    });
    assert.deepEqual(r3.newCritical, ['fp_exa']);
    assert.equal(db.getIncident('fp_exa')!.status, 'open');
  } finally {
    db.close();
  }
});

test('runProbes checks configured endpoints safely without throwing on timeouts or HTTP errors', async () => {
  const seenAuth = new Map<string, string | null>();
  const fakeFetch: typeof fetch = async (url, init) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    seenAuth.set(u, new Headers(init?.headers).get('authorization'));
    if (u.includes('llm-swap')) return new Response('{"data":[]}', { status: 200 });
    if (u.includes('keyed')) return new Headers(init?.headers).get('authorization') === 'Bearer prov-secret'
      ? new Response('{"data":[]}', { status: 200 })
      : new Response('unauthorized', { status: 401 });
    if (u.includes('clef')) return new Response('bad gateway', { status: 502 });
    throw new Error('connect ECONNREFUSED');
  };
  const results = await runProbes({
    deployment: {
      providers: {
        local: { baseUrl: 'http://llm-swap:11436/v1' },
        keyed: { baseUrl: 'http://keyed:11436/v1', apiKeyEnv: 'PROV_KEY' },
        clef: { baseUrl: 'http://clef:11436/v1' },
        broken: { baseUrl: 'http://dead:9999/v1' },
      },
      extensions: {},
    },
    env: { QUACK_EXA_API_KEY: 'secret-key', PROV_KEY: 'prov-secret' },
    fetch: fakeFetch,
    now: () => 1000,
  });
  const byName = new Map(results.map((r) => [r.name, r]));
  assert.equal(byName.get('provider:local')?.status, 'ok');
  assert.equal(byName.get('provider:keyed')?.status, 'ok');
  assert.equal(seenAuth.get('http://keyed:11436/v1/models'), 'Bearer prov-secret');
  assert.equal(byName.get('provider:clef')?.status, 'error');
  assert.equal(byName.get('provider:broken')?.status, 'error');
  assert.equal(byName.get('env:exa')?.status, 'ok');
  assert.match(byName.get('env:exa')?.detail ?? '', /presence only/);
  assert.ok(!JSON.stringify(results).includes('secret-key'), 'probes must never leak secrets');
  assert.ok(!JSON.stringify(results).includes('prov-secret'), 'probes must never leak provider keys');
});

test('doctorReportKind validates schema, evidence grounding, outcome, and summary', () => {
  const valid = JSON.stringify({
    generatedAt: '2026-12-22T17:00:00Z',
    windowHours: 24,
    status: 'degraded',
    summary: 'Exa quota exhausted across 2 sessions.',
    probes: [{ name: 'provider:local', status: 'ok', latencyMs: 12, detail: 'HTTP 200' }],
    findings: [{
      fingerprint: 'fp_exa',
      severity: 'critical',
      category: 'quota',
      title: 'Exa 402 Payment Required',
      diagnosis: 'Exa account balance hit zero, causing web_search failures.',
      impact: { occurrences: 2, sessions: 2, silentSuccesses: 1, firstSeen: '2026-12-22T10:00:00Z', lastSeen: '2026-12-22T12:00:00Z' },
      evidence: [{ sessionKey: 'research:1', tool: 'web_search', excerpt: 'Exa 402 Payment Required' }],
      remediation: { summary: 'Top off Exa API credits.' },
    }],
  });
  assert.deepEqual(doctorReportKind.validate!(valid), []);
  assert.equal(doctorReportKind.outcome!(valid), 'degraded');
  assert.match(doctorReportKind.summarize!(valid), /degraded/i);

  // Finding with empty evidence array must fail validation.
  const noEvidence = JSON.stringify({
    ...JSON.parse(valid),
    findings: [{ ...JSON.parse(valid).findings[0], evidence: [] }],
  });
  assert.ok(doctorReportKind.validate!(noEvidence).length > 0);

  // Malformed finding (missing impact or non-object entry) returns validation issues instead of throwing.
  const missingImpact = JSON.stringify({
    ...JSON.parse(valid),
    findings: [{ ...JSON.parse(valid).findings[0], impact: undefined }, null],
  });
  assert.ok(doctorReportKind.validate!(missingImpact).length >= 2);
});

test('createDoctorApp indexes run.ended events, emits doctor.incident once per new critical, and serves REST + MCP', async () => {
  const emitted: DomainEvent[] = [];
  let listener: ((session: string, event: { type: string; data: Record<string, unknown> }) => void) | undefined;
  const seenUrls: string[] = [];
  const distFetch: typeof fetch = async (url) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    seenUrls.push(u);
    if (u.includes('/export')) {
      return new Response(JSON.stringify({
        session: { key: 'research:exa-fail', agent: 'quack', title: 'Exa test', lastActivity: '2026-12-22T12:00:00Z' },
        transcript: [
          { kind: 'pi.tool-result', ts: 1700000001000, model: [{ role: 'toolResult', toolName: 'web_search', isError: true, content: [{ type: 'text', text: 'Exa 402 Payment Required: insufficient credits' }] }] },
        ],
        artifacts: [],
      }), { status: 200 });
    }
    if (u.includes('/invocations')) {
      return new Response(JSON.stringify({ submissionId: 'sub-1', status: 'placed' }), { status: 202 });
    }
    const parsed = new URL(u);
    assert.equal(parsed.searchParams.get('orderBy'), 'lastActivity', 'scanRecent must use bare orderBy field name');
    return new Response(JSON.stringify({ sessions: [{ key: 'research:exa-fail' }] }), { status: 200 });
  };
  const ctx: AppContext = {
    settings: {},
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    fetch: distFetch,
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: { local: { baseUrl: 'http://llm-swap:11436/v1', models: {} } }, extensions: {} } as never,
    env: {},
    subscribe: (fn) => { listener = fn as never; return () => {}; },
    emit: (ev) => emitted.push(ev),
  };
  const app = createDoctorApp(ctx, { probeFetch: async () => new Response('{}', { status: 200 }), now: () => 1700000010000 });
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  try {
    listener!('research:exa-fail', { type: 'run.ended', data: { outcome: 'succeeded', failedSteps: [] } });
    await app.waitIdle();
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]!.type, 'doctor.incident');

    const sumRes = await baseFetch('http://doctor/summary');
    assert.equal(sumRes.status, 200);
    const sum = (await sumRes.json()) as { openCritical: number; incidents: Array<{ fingerprint: string; silentSuccessCount: number }> };
    assert.equal(sum.openCritical, 1);
    assert.equal(sum.incidents[0]!.silentSuccessCount, 1);

    const fp = sum.incidents[0]!.fingerprint;
    const ackRes = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/ack`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'acknowledged', note: 'investigating' }),
    });
    assert.equal(ackRes.status, 200);

    const sumAfter = (await (await baseFetch('http://doctor/summary')).json()) as { openCritical: number };
    assert.equal(sumAfter.openCritical, 0);

    // POST /scan exercises scanRecent with bare orderBy=lastActivity.
    const scanRes = await baseFetch('http://doctor/scan?limit=10', { method: 'POST' });
    assert.equal(scanRes.status, 200);
    assert.ok(seenUrls.some((u) => u.includes('/sessions?orderBy=lastActivity&pageSize=10')));

    // MCP doctor_summary works and doctor_ack rejects invalid statuses.
    const mcpRes = await baseFetch('http://doctor/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'doctor_summary', arguments: {} } }),
    });
    assert.equal(mcpRes.status, 200);
    const badAckRes = await baseFetch('http://doctor/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'doctor_ack', arguments: { fingerprint: fp, status: 'bogus' } } }),
    });
    const badAck = (await badAckRes.json()) as { result?: { isError?: boolean } };
    assert.equal(badAck.result?.isError, true);

    // POST /investigate starts a doctor session for full healthcheck or a specific fingerprint.
    const invRes = await baseFetch('http://doctor/investigate', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fingerprint: fp }),
    });
    assert.equal(invRes.status, 202);
    const invBody = (await invRes.json()) as { session: string; title: string };
    assert.equal(invRes.headers.get('location'), `/sessions/${encodeURIComponent(invBody.session)}`);
    assert.match(invBody.session, /^doctor:issue-/);
    assert.ok(seenUrls.some((u) => u.includes('/invocations?agent=quack')));
  } finally {
    await app.stop();
  }
});

test('openDoctorDb reconciles stale occurrences on rescan and classifyError groups canonical sandbox/rubric failures', () => {
  const db = openDoctorDb(':memory:');
  try {
    db.recordSessionScan({
      sessionKey: 's:stale', contentHash: 'old', outcome: 'succeeded', silentSuccess: true, scannedAt: 1000,
      events: [{ fingerprint: 'fp_bogus', category: 'auth', severity: 'critical', tool: 'read', title: 'stale false positive', excerpt: 'line 401:', seenAt: 1000 }],
    });
    assert.ok(db.getIncident('fp_bogus'));

    // Re-scanning the same session with 0 events removes the stale occurrence and deletes the orphaned incident.
    db.recordSessionScan({
      sessionKey: 's:stale', contentHash: 'new', outcome: 'succeeded', silentSuccess: false, scannedAt: 2000,
      events: [],
    });
    assert.equal(db.getIncident('fp_bogus'), undefined);
    assert.equal(db.listIncidents().length, 0);
  } finally {
    db.close();
  }

  // Canonical grouping collapses volatile prefixes/versions into one fingerprint and plain title.
  const g1 = classifyError('bash', 'M file.ts\nAuthor identity unknown\n*** Please tell me who you are. Run git config user.email');
  const g2 = classifyError('bash', 'A other.ts\nAuthor identity unknown\n*** Please tell me who you are. Run git config user.email');
  assert.equal(g1.title, 'Git author identity not configured');
  assert.equal(fingerprintError(g1.category, 'bash', 'M file.ts\nAuthor identity unknown'), fingerprintError(g2.category, 'bash', 'A other.ts\nAuthor identity unknown'));

  const r1 = classifyError('deliver', 'Not delivered; github.pr v1: 73% failed');
  const r2 = classifyError('deliver', 'Not delivered; github.pr v4: 100% failed');
  assert.equal(r1.title, 'github.pr delivery blocked by rubric');
  assert.equal(fingerprintError(r1.category, 'deliver', 'Not delivered; github.pr v1: 73% failed'), fingerprintError(r2.category, 'deliver', 'Not delivered; github.pr v4: 100% failed'));

  // Missing-module pattern captures the actual package name in Node's Error [ERR_MODULE_NOT_FOUND] format.
  const m1Text = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'react' imported from /session/repo/index.ts";
  const m2Text = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'lodash' imported from /session/repo/index.ts";
  const m1 = classifyError('bash', m1Text);
  const m2 = classifyError('bash', m2Text);
  assert.equal(m1.title, 'Missing module in sandbox: react');
  assert.equal(m2.title, 'Missing module in sandbox: lodash');
  assert.notEqual(fingerprintError(m1.category, 'bash', m1Text), fingerprintError(m2.category, 'bash', m2Text));

  const cmd = classifyError('bash', '/bin/bash: line 2: curl: command not found');
  assert.equal(cmd.title, 'Missing command in sandbox: curl');
  const edit = classifyError('edit', '<harness> [error] Could not find the exact text in src/app.ts');
  assert.equal(edit.title, 'File edit failed: target text mismatch');

  // Rubric review/format failures group canonically instead of spawning one incident per score.
  const rev1 = classifyError('submit_review', 'github.review v2: 69% (github.reviewer@23), failed: - missed check');
  const rev2 = classifyError('submit_review', 'github.review v1: 55% (github.reviewer@23), failed: - missed other');
  assert.equal(rev1.title, 'github.review failed rubric check');
  assert.equal(
    fingerprintError(rev1.category, 'submit_review', 'github.review v2: 69% (github.reviewer@23), failed: - missed check'),
    fingerprintError(rev2.category, 'submit_review', 'github.review v1: 55% (github.reviewer@23), failed: - missed other'),
  );
  const fmt = classifyError('submit_review', 'artifacts/review.md does not match github.review: - missing Findings');
  assert.equal(fmt.title, 'github.review format check failed');
});

test('extractDiagnostics ignores routine coding noise while surfacing real sandbox, outage, and limit-reached faults', () => {
  const errEntry = (ts: number, toolName: string, text: string) => ({
    kind: 'pi.tool-result',
    ts,
    model: [{ role: 'toolResult', toolName, isError: true, content: [{ type: 'text', text }] }],
  });
  const noisy = extractDiagnostics({
    session: { key: 'coding:noise-1', agent: 'quack', title: 'Routine iteration', lastActivity: '2026-12-22T12:00:00Z' },
    transcript: [
      errEntry(1700000001000, 'submit_mockup', 'Rejected by tailnet: Revise v2 — billing and 402 copy looks jargony. ```mockup-review []```'),
      errEntry(1700000002000, 'deliver_artifact', 'Rejected by operator: quota card is too wide'),
      errEntry(1700000003000, 'bash', 'Tool bash was interrupted by user'),
      errEntry(1700000004000, 'edit', '<harness> [error] Could not find the exact text in src/app.ts'),
      errEntry(1700000005000, 'deliver', 'Not delivered; github.pr v1: 73% failed'),
      errEntry(1700000006000, 'submit_review', 'github.review v2: 69% (github.reviewer@23), failed: - missed check'),
      errEntry(1700000007000, 'submit_review', 'artifacts/review.md does not match github.review: - missing Findings'),
      errEntry(1700000008000, 'bash', "packages/foo/src/bar.ts:12: const p = 'node_modules/pkg';"),
      errEntry(1700000009000, 'bash', 'ls: cannot access repo/node_modules: No such file or directory'),
      errEntry(1700000010000, 'bash', "fatal: unable to resolve revision 'origin/main'"),
      errEntry(1700000011000, 'bash', "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/session/workspace/repo/dist/app.js' imported from /session/workspace/repo/index.ts"),
      errEntry(1700000012000, 'bash', "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './helper.ts' imported from /session/workspace/repo/index.ts"),
    ],
    artifacts: [],
  }, { outcome: 'succeeded' });
  assert.equal(noisy.events.length, 0);
  assert.equal(noisy.silentSuccess, false);

  const real = extractDiagnostics({
    session: { key: 'coding:real-1', agent: 'quack', title: 'Real sandbox faults', lastActivity: '2026-12-22T12:00:00Z' },
    transcript: [
      errEntry(1700000020000, 'bash', 'Author identity unknown\n*** Please tell me who you are. Run git config user.email'),
      errEntry(1700000021000, 'bash', '/bin/bash: line 2: curl: command not found'),
      errEntry(1700000022000, 'bash', "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'react' imported from /session/repo/index.ts"),
    ],
    artifacts: [],
  }, { outcome: 'succeeded' });
  assert.equal(real.silentSuccess, true);
  assert.deepEqual(
    real.events.filter((e) => e.category === 'sandbox_env').map((e) => e.title),
    ['Git author identity not configured', 'Missing command in sandbox: curl', 'Missing module in sandbox: react'],
  );
});

test('extractDiagnostics suppresses tool validation, non-unique edit, branch-moved deliver, and quoted status dumps', () => {
  const errEntry = (ts: number, toolName: string, text: string) => ({
    kind: 'pi.tool-result',
    ts,
    model: [{ role: 'toolResult', toolName, isError: true, content: [{ type: 'text', text }] }],
  });
  const res = extractDiagnostics({
    session: { key: 'coding:prod-fp-1', agent: 'quack', title: 'Prod false positives', lastActivity: '2026-12-23T12:00:00Z' },
    transcript: [
      errEntry(1700000101000, 'ask_question', '<harness> [error] Validation failed for tool "ask_question": - question: missing Received arguments: { "id": "auth-audience", "header": "Auth", "title": "Who calls this operator API, and how do they authenticate?", "detail": "Unauthorized callers get HTTP 401" }'),
      errEntry(1700000102000, 'ask_question', '<harness> [error] Validation failed for tool "ask_question": - question: missing Received arguments: { "id": "rate-limit", "header": "Rate limit", "title": "What rate limit applies?" }'),
      errEntry(1700000103000, 'edit', '<harness> [error] Found 2 occurrences of the text in artifacts/spec.json. The text must be unique. Please provide more context to make it unique. </harness>'),
      errEntry(1700000104000, 'deliver', 'Nothing was pushed: dependabot/npm_and_yarn/foo moved from a1b2c3d4e5f6 to 9876543210ab since checkout; call checkout_task again to rebase onto the new head.'),
      errEntry(1700000105000, 'bash', "/v1/health get getHealth ['200', '401', '503', 'default']\n/v1/leases post acquireLease ['200', '201', '400', '401', '402', '403', '429', '502', '503', '504']"),
      errEntry(1700000106000, 'bash', '{"responses": {"401": {"description": "missing"}, "403": {"description": "token mismatch"}, "402": {}, "429": {}, "502": {}, "503": {}, "504": {}}}'),
      errEntry(1700000107000, 'bash', '{"count": 401, "total": 402, "port": 503, "retries": 429}'),
    ],
    artifacts: [],
  }, { outcome: 'succeeded' });

  assert.deepEqual(res.events, []);
  assert.equal(res.silentSuccess, false);
});

test('classifyError matches real HTTP status errors without matching quoted or bare data literals', () => {
  const realCases: Array<[string, string, 'quota' | 'auth' | 'connection']> = [
    ['web_search', 'HTTP 402', 'quota'],
    ['web_search', 'HTTP/1.1 402', 'quota'],
    ['web_search', 'status: 402', 'quota'],
    ['web_search', 'status=402', 'quota'],
    ['web_search', '{"status_code": 402}', 'quota'],
    ['web_search', '402 Payment Required', 'quota'],
    ['web_search', 'Exa API returned 402', 'quota'],
    ['gmail_search', 'HTTP 401', 'auth'],
    ['gmail_search', 'HTTP/1.1 401', 'auth'],
    ['gmail_search', '{"status": 401}', 'auth'],
    ['gmail_search', '{"status":401}', 'auth'],
    ['gmail_search', "{'status': 401}", 'auth'],
    ['gmail_search', 'rmfakecloud login: status 401', 'auth'],
    ['gmail_search', 'api answered 401', 'auth'],
    ['gmail_search', 'api returned 401', 'auth'],
    ['gmail_search', 'auth failed with code 401', 'auth'],
    ['gmail_search', '401 Unauthorized', 'auth'],
    ['github', 'HTTP 403 Forbidden', 'auth'],
    ['github', '403 Forbidden', 'auth'],
    ['github', '{"status": 403, "message": "Forbidden"}', 'auth'],
    ['github', 'status: 403 token lacks permission', 'auth'],
    ['github', 'HTTP 403: API rate limit exceeded', 'connection'],
    ['web_fetch', 'HTTP 429', 'connection'],
    ['web_fetch', 'status=429', 'connection'],
    ['web_fetch', '429 Too Many Requests', 'connection'],
    ['web_fetch', 'HTTP 502 Bad Gateway', 'connection'],
    ['web_fetch', '502 Bad Gateway', 'connection'],
    ['web_fetch', 'error 502', 'connection'],
    ['web_fetch', '{"error": 502}', 'connection'],
    ['web_fetch', 'upstream: 502 ', 'connection'],
    ['web_fetch', '{"code": 503}', 'connection'],
    ['web_fetch', 'capacity service answered 503', 'connection'],
    ['web_fetch', '503 Service Unavailable', 'connection'],
    ['web_fetch', '504 Gateway Timeout', 'connection'],
  ];
  for (const [tool, msg, expected] of realCases) {
    assert.equal(classifyError(tool, msg).category, expected, `expected ${expected} for: ${msg}`);
  }

  // Quoted status literals and non-HTTP numbers must stay generic tool_error, not critical auth/quota/connection.
  const benignCases = [
    "/v1/health get getHealth ['200', '401', '503', 'default']",
    '["200", "401", "402", "403", "429", "502", "503", "504"]',
    "'401'",
    '"401"',
    'status: "401"',
    "status: '402'",
    '{"status": "401"}',
    '{"code": "503"}',
    '{"responses": {"403": {"description": "token mismatch"}}}',
    '{"count": 401, "port": 503}',
    'line 401: expected [200, 402, 429, 502, 503, 504]',
  ];
  for (const msg of benignCases) {
    assert.equal(classifyError('bash', msg).category, 'tool_error', `expected tool_error for benign text: ${msg}`);
  }
});

test('classifyAudience splits operator config/env categories from internal code/model defects', () => {
  for (const cat of ['auth', 'quota', 'connection', 'sandbox_env'] as const) {
    assert.equal(classifyAudience(cat), 'operator', `${cat} should route to operator`);
  }
  for (const cat of ['model_fault', 'judge_outage', 'tool_error', 'loop_guard'] as const) {
    assert.equal(classifyAudience(cat), 'internal', `${cat} should route to internal`);
  }
});

test('openDoctorDb migrates legacy DB without fix_session_key, splits audiences, and persists fixSessionKey', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-doctor-migrate-'));
  const dbPath = join(dir, 'doctor.sqlite');
  try {
    // Seed a pre-v2 database lacking the fix_session_key column.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE scanned_sessions (session_key TEXT PRIMARY KEY, content_hash TEXT NOT NULL, outcome TEXT NOT NULL, silent_success INTEGER NOT NULL DEFAULT 0, error_count INTEGER NOT NULL DEFAULT 0, scanned_at INTEGER NOT NULL);
      CREATE TABLE incidents (fingerprint TEXT PRIMARY KEY, category TEXT NOT NULL, severity TEXT NOT NULL, tool TEXT NOT NULL, title TEXT NOT NULL, sample_excerpt TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 1, session_count INTEGER NOT NULL DEFAULT 1, silent_success_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open', ack_note TEXT, acked_at INTEGER, updated_at INTEGER NOT NULL);
      CREATE TABLE occurrences (id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint TEXT NOT NULL, session_key TEXT NOT NULL, tool TEXT NOT NULL, excerpt TEXT NOT NULL, excerpt_hash TEXT NOT NULL, outcome TEXT NOT NULL, seen_at INTEGER NOT NULL, UNIQUE(fingerprint, session_key, excerpt_hash));
    `);
    legacy.prepare(`
      INSERT INTO incidents (fingerprint, category, severity, tool, title, sample_excerpt, first_seen, last_seen, count, session_count, silent_success_count, status, updated_at)
      VALUES ('fp_legacy_op', 'quota', 'critical', 'web_search', 'Exa quota', '402 Payment Required', 1000, 1000, 1, 1, 0, 'open', 1000)
    `).run();
    legacy.close();

    const db = openDoctorDb(dbPath);
    try {
      const legacyInc = db.getIncident('fp_legacy_op')!;
      assert.equal(legacyInc.audience, 'operator');
      assert.equal(legacyInc.fixSessionKey, null);

      db.recordSessionScan({
        sessionKey: 's:internal-1', contentHash: 'hi1', outcome: 'failed', silentSuccess: false, scannedAt: 2000,
        events: [{ fingerprint: 'fp_int', category: 'model_fault', severity: 'critical', tool: 'model', title: 'Compaction crash', excerpt: 'Compaction failed: token limit', seenAt: 2000 }],
      });
      assert.equal(db.setFixSession('fp_int', 'impl:doctor-fp_int', 2500), true);
      assert.equal(db.getIncident('fp_int')?.fixSessionKey, 'impl:doctor-fp_int');

      const opList = db.listIncidents({ audience: 'operator' });
      const intList = db.listIncidents({ audience: 'internal' });
      assert.deepEqual(opList.map((i) => i.fingerprint), ['fp_legacy_op']);
      assert.deepEqual(intList.map((i) => i.fingerprint), ['fp_int']);

      const sum = db.summary();
      assert.equal(sum.openOperator, 1);
      assert.equal(sum.openInternal, 1);
      assert.equal(sum.openTotal, 2);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createDoctorApp filters incidents by audience, reports openOperator/openInternal, and launches fix-pr sessions', async () => {
  const submitted: Array<{ url: string; body: Record<string, unknown> }> = [];
  let listener: ((session: string, event: { type: string; data: Record<string, unknown> }) => void) | undefined;
  const distFetch: typeof fetch = async (url, init) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (u.includes('/export')) {
      return new Response(JSON.stringify({
        session: { key: 'coding:mixed-1', agent: 'quack', title: 'Mixed run', lastActivity: '2026-12-22T12:00:00Z' },
        transcript: [
          { kind: 'pi.tool-result', ts: 1700000001000, model: [{ role: 'toolResult', toolName: 'web_search', isError: true, content: [{ type: 'text', text: 'Exa 402 Payment Required' }] }] },
          { kind: 'pi.tool-result', ts: 1700000002000, model: [{ role: 'toolResult', toolName: 'model', isError: true, content: [{ type: 'text', text: 'Compaction failed: token limit exceeded' }] }] },
        ],
        artifacts: [],
      }), { status: 200 });
    }
    if (u.includes('/invocations')) {
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      submitted.push({ url: u, body: JSON.parse(raw) as Record<string, unknown> });
      return new Response(JSON.stringify({ submissionId: 'sub-fix', status: 'placed' }), { status: 202 });
    }
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  };
  const ctx: AppContext = {
    settings: {},
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    fetch: distFetch,
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: {}, extensions: {} } as never,
    env: {},
    subscribe: (fn) => { listener = fn as never; return () => {}; },
    emit: () => {},
  };
  const app = createDoctorApp(ctx, { probeFetch: async () => new Response('{}', { status: 200 }), now: () => 1700000010000 });
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  try {
    listener!('coding:mixed-1', { type: 'run.ended', data: { outcome: 'failed', failedSteps: [] } });
    await app.waitIdle();

    const sum = (await (await baseFetch('http://doctor/summary')).json()) as { openOperator: number; openInternal: number; openTotal: number };
    assert.equal(sum.openTotal, 2);
    assert.equal(sum.openOperator, 1);
    assert.equal(sum.openInternal, 1);

    const opRes = (await (await baseFetch('http://doctor/incidents?audience=operator')).json()) as { incidents: Array<{ fingerprint: string; audience: string; category: string }> };
    const intRes = (await (await baseFetch('http://doctor/incidents?audience=internal')).json()) as { incidents: Array<{ fingerprint: string; audience: string; category: string; title: string; fixSessionKey: string | null }> };
    assert.equal(opRes.incidents.length, 1);
    assert.equal(opRes.incidents[0]!.audience, 'operator');
    assert.equal(intRes.incidents.length, 1);
    assert.equal(intRes.incidents[0]!.audience, 'internal');
    assert.equal(intRes.incidents[0]!.fixSessionKey, null);

    const badAudience = await baseFetch('http://doctor/incidents?audience=unknown');
    assert.equal(badAudience.status, 400);

    const fp = intRes.incidents[0]!.fingerprint;
    // Manifest pages must expose the fix-pr route for the distributor proxy.
    assert.ok(manifest.pages?.some((p) => p.method === 'POST' && p.path instanceof RegExp && p.path.test(`/incidents/${fp}/fix-pr`)));

    const wrongMethod = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`);
    assert.equal(wrongMethod.status, 405);

    const missing = await baseFetch('http://doctor/incidents/does-not-exist/fix-pr', { method: 'POST' });
    assert.equal(missing.status, 404);

    // Operator-audience incidents are rejected with 422 instead of opening a code-fix PR session.
    const opFp = opRes.incidents[0]!.fingerprint;
    const opReject = await baseFetch(`http://doctor/incidents/${encodeURIComponent(opFp)}/fix-pr`, { method: 'POST' });
    assert.equal(opReject.status, 422);
    assert.equal(submitted.length, 0);

    const fixRes = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' });
    assert.equal(fixRes.status, 202);
    assert.equal(fixRes.headers.get('location'), `/sessions/${encodeURIComponent(`impl:doctor-${fp}`)}`);
    const fixBody = (await fixRes.json()) as { session: string; title: string };
    assert.equal(fixBody.session, `impl:doctor-${fp}`);
    assert.equal(fixBody.title, `Fix: ${intRes.incidents[0]!.title}`);

    assert.equal(submitted.length, 1);
    assert.ok(submitted[0]!.url.includes(`/sessions/${encodeURIComponent(`impl:doctor-${fp}`)}/invocations?agent=quack`));
    assert.equal(submitted[0]!.body.title, `Fix: ${intRes.incidents[0]!.title}`);
    assert.match(String(submitted[0]!.body.input), /implementer/);
    assert.match(String(submitted[0]!.body.input), /fagerbergj\/quack/);
    assert.match(String(submitted[0]!.body.input), /coding:mixed-1/);
    assert.match(String(submitted[0]!.body.input), /Compaction failed: token limit exceeded/);

    // Repeat fix-pr returns the existing fixSessionKey idempotently with Location header without re-submitting.
    const repeatRes = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' });
    assert.equal(repeatRes.status, 202);
    assert.equal(repeatRes.headers.get('location'), `/sessions/${encodeURIComponent(`impl:doctor-${fp}`)}`);
    assert.deepEqual(await repeatRes.json(), fixBody);
    assert.equal(submitted.length, 1);

    const after = (await (await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}`)).json()) as { incident: { fixSessionKey: string | null } };
    assert.equal(after.incident.fixSessionKey, `impl:doctor-${fp}`);

    // MCP doctor_summary head line includes operator and internal counts.
    const mcpSum = await baseFetch('http://doctor/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'doctor_summary', arguments: {} } }),
    });
    const mcpBody = (await mcpSum.json()) as { result?: { content?: Array<{ text?: string }> } };
    assert.match(mcpBody.result?.content?.[0]?.text ?? '', /operator=1, internal=1/);

    // Resolving an incident causes POST /incidents/:fp/fix-pr to reject with 409 Conflict.
    const resolveRes = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/ack`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', note: 'fixed in PR' }),
    });
    assert.equal(resolveRes.status, 200);
    const resolvedFix = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' });
    assert.equal(resolvedFix.status, 409);
    assert.equal(submitted.length, 1);
  } finally {
    await app.stop();
  }
});

test('createDoctorApp fix-pr lifecycle rejects active sessions with 409, retries failed/cancelled/missing sessions, and supports force/cancel', async () => {
  const submitted: Array<{ url: string; body: Record<string, unknown> }> = [];
  let listener: ((session: string, event: { type: string; data: Record<string, unknown> }) => void) | undefined;
  let sessionLookup: () => Response = () => new Response('{}', { status: 404 });

  const distFetch: typeof fetch = async (url, init) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (u.includes('/export')) {
      return new Response(JSON.stringify({
        session: { key: 'coding:fix-life-1', agent: 'quack', title: 'Lifecycle test', lastActivity: '2026-12-23T12:00:00Z' },
        transcript: [
          { kind: 'pi.tool-result', ts: 1700000002000, model: [{ role: 'toolResult', toolName: 'model', isError: true, content: [{ type: 'text', text: 'Compaction failed: token limit exceeded' }] }] },
        ],
        artifacts: [],
      }), { status: 200 });
    }
    if (u.includes('/invocations')) {
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      submitted.push({ url: u, body: JSON.parse(raw) as Record<string, unknown> });
      return new Response(JSON.stringify({ submissionId: `sub-${submitted.length}`, status: 'placed' }), { status: 202 });
    }
    if (/\/sessions\/[^/?]+$/.test(u)) return sessionLookup();
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  };

  const ctx: AppContext = {
    settings: {},
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    fetch: distFetch,
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: {}, extensions: {} } as never,
    env: {},
    subscribe: (fn) => { listener = fn as never; return () => {}; },
    emit: () => {},
  };
  const app = createDoctorApp(ctx, { probeFetch: async () => new Response('{}', { status: 200 }), now: () => 1700000010000 });
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  try {
    listener!('coding:fix-life-1', { type: 'run.ended', data: { outcome: 'failed', failedSteps: [] } });
    await app.waitIdle();

    const intRes = (await (await baseFetch('http://doctor/incidents?audience=internal')).json()) as { incidents: Array<{ fingerprint: string }> };
    const fp = intRes.incidents[0]!.fingerprint;
    const expectedKey = `impl:doctor-${fp}`;

    assert.ok(manifest.pages?.some((p) => p.method === 'POST' && p.path instanceof RegExp && p.path.test(`/incidents/${fp}/fix-pr/cancel`)));

    const first = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' });
    assert.equal(first.status, 202);
    assert.equal(submitted.length, 1);

    // Active running or queued session returns 409 Conflict with existingSession.
    for (const activeState of ['running', 'queued'] as const) {
      sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: activeState }), { status: 200 });
      const conflict = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' });
      assert.equal(conflict.status, 409);
      const conflictBody = (await conflict.json()) as { status: number; existingSession?: string };
      assert.equal(conflictBody.existingSession, expectedKey);
      assert.equal(submitted.length, 1);
    }

    // Failed, cancelled, and deleted (404) sessions clear stale fixSessionKey and re-launch.
    sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: 'stopped', lastRun: { outcome: 'failed' } }), { status: 200 });
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 2);

    sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: 'stopped', lastRun: { outcome: 'cancelled' } }), { status: 200 });
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 3);

    sessionLookup = () => new Response(JSON.stringify({ detail: 'no such session' }), { status: 404 });
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 4);

    // Succeeded session returns 202 idempotently unless { force: true } is supplied.
    sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: 'stopped', lastRun: { outcome: 'succeeded' } }), { status: 200 });
    const idemp = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' });
    assert.equal(idemp.status, 202);
    assert.equal(submitted.length, 4);

    const forced = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(forced.status, 202);
    assert.equal(submitted.length, 5);

    // POST /incidents/:fp/fix-pr/cancel clears fixSessionKey so a fresh run can start.
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr/cancel`)).status, 405);
    assert.equal((await baseFetch('http://doctor/incidents/does-not-exist/fix-pr/cancel', { method: 'POST' })).status, 404);
    const cancelRes = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelBody = (await cancelRes.json()) as { incident: { fixSessionKey: string | null }; cleared: string | null };
    assert.equal(cancelBody.cleared, expectedKey);
    assert.equal(cancelBody.incident.fixSessionKey, null);

    sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: 'running' }), { status: 200 });
    const afterCancel = await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' });
    assert.equal(afterCancel.status, 202);
    assert.equal(submitted.length, 6);
  } finally {
    await app.stop();
  }
});

test('createDoctorApp inspectFixSession handles real Sessions API idle shapes and 500 lookups without double-invoking', async () => {
  const submitted: string[] = [];
  let listener: ((session: string, event: { type: string; data: Record<string, unknown> }) => void) | undefined;
  let sessionLookup: () => Response = () => new Response('{}', { status: 404 });

  const distFetch: typeof fetch = async (url) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (u.includes('/export')) {
      return new Response(JSON.stringify({
        session: { key: 'coding:idle-1', agent: 'quack', title: 'Idle shape test', lastActivity: '2026-12-23T12:00:00Z' },
        transcript: [
          { kind: 'pi.tool-result', ts: 1700000002000, model: [{ role: 'toolResult', toolName: 'model', isError: true, content: [{ type: 'text', text: 'Compaction failed: token limit exceeded' }] }] },
        ],
        artifacts: [],
      }), { status: 200 });
    }
    if (u.includes('/invocations')) {
      submitted.push(u);
      return new Response(JSON.stringify({ submissionId: `sub-${submitted.length}`, status: 'placed' }), { status: 202 });
    }
    if (/\/sessions\/[^/?]+$/.test(u)) return sessionLookup();
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  };

  const app = createDoctorApp(
    {
      settings: {},
      dbPath: ':memory:',
      distributorUrl: 'http://dist.local',
      fetch: distFetch,
      deployment: { providers: {}, extensions: {} } as never,
      env: {},
      subscribe: (fn) => { listener = fn as never; return () => {}; },
      emit: () => {},
    },
    { probeFetch: async () => new Response('{}', { status: 200 }), now: () => 1700000010000 },
  );
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  try {
    listener!('coding:idle-1', { type: 'run.ended', data: { outcome: 'failed', failedSteps: [] } });
    await app.waitIdle();
    const { incidents } = (await (await baseFetch('http://doctor/incidents?audience=internal')).json()) as { incidents: Array<{ fingerprint: string }> };
    const fp = incidents[0]!.fingerprint;
    const expectedKey = `impl:doctor-${fp}`;

    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 1);

    // Real Sessions API shape: idle without lastRun (first run not reported yet) is unknown -> idempotent 202, no double-invoke.
    sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: 'idle' }), { status: 200 });
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 1);

    // idle with lastRun missing outcome is also unknown -> idempotent 202.
    sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: 'idle', lastRun: {} }), { status: 200 });
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 1);

    // Lookup HTTP 500 is unknown -> idempotent 202.
    sessionLookup = () => new Response(JSON.stringify({ detail: 'db error' }), { status: 500 });
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 1);

    // idle + lastRun.outcome === 'succeeded' -> idempotent 202.
    sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: 'idle', lastRun: { outcome: 'succeeded' } }), { status: 200 });
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 1);

    // idle + lastRun.outcome === 'failed' -> terminal -> clears stale key and re-launches.
    sessionLookup = () => new Response(JSON.stringify({ key: expectedKey, state: 'idle', lastRun: { outcome: 'failed' } }), { status: 200 });
    assert.equal((await baseFetch(`http://doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' })).status, 202);
    assert.equal(submitted.length, 2);
  } finally {
    await app.stop();
  }
});

test('createDoctorApp supports async 202 scan/probe jobs, Idempotency-Key on /investigate, and cursor pagination on /incidents', async () => {
  let clock = 1700000000000;
  let failScanList = false;
  let invCount = 0;
  let resolveProbeGate: (() => void) | undefined;
  const probeGate = new Promise<void>((r) => { resolveProbeGate = r; });

  const distFetch: typeof fetch = async (url) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (u.includes('/invocations')) {
      invCount++;
      return new Response(JSON.stringify({ submissionId: `sub-${invCount}`, status: 'placed' }), { status: 202 });
    }
    if (u.includes('/export')) {
      return new Response(JSON.stringify({
        session: { key: 'research:multi', agent: 'quack', title: 'Multi', lastActivity: '2026-12-23T12:00:00Z' },
        transcript: [
          { kind: 'pi.tool-result', ts: 1700000001000, model: [{ role: 'toolResult', toolName: 'web_search', isError: true, content: [{ type: 'text', text: 'Exa 402 Payment Required' }] }] },
          { kind: 'pi.tool-result', ts: 1700000002000, model: [{ role: 'toolResult', toolName: 'gmail_search', isError: true, content: [{ type: 'text', text: '401 Unauthorized: invalid_grant' }] }] },
          { kind: 'pi.tool-result', ts: 1700000002000, model: [{ role: 'toolResult', toolName: 'model', isError: true, content: [{ type: 'text', text: 'Compaction failed: token limit exceeded' }] }] },
          { kind: 'pi.tool-result', ts: 1700000003000, model: [{ role: 'toolResult', toolName: 'bash', isError: true, content: [{ type: 'text', text: '/bin/bash: line 1: curl: command not found' }] }] },
        ],
        artifacts: [],
      }), { status: 200 });
    }
    if (failScanList) return new Response('boom', { status: 500 });
    return new Response(JSON.stringify({ sessions: [{ key: 'research:multi', state: 'idle' }] }), { status: 200 });
  };

  const app = createDoctorApp(
    {
      settings: {},
      dbPath: ':memory:',
      distributorUrl: 'http://dist.local',
      fetch: distFetch,
      deployment: { providers: { local: { baseUrl: 'http://llm-swap:11436/v1', models: {} } }, extensions: {} } as never,
      env: {},
      subscribe: () => () => {},
      emit: () => {},
    },
    {
      probeFetch: async () => { await probeGate; return new Response('{}', { status: 200 }); },
      now: () => (clock += 10),
    },
  );
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  try {
    assert.ok(manifest.pages?.some((p) => p.method === 'GET' && p.path instanceof RegExp && p.path.test('/jobs/job-123')));

    // Async POST /probe via Prefer: respond-async returns 202 + Location + Retry-After, then succeeds on GET /jobs/:id.
    const probeAsync = await baseFetch('http://doctor/probe', { method: 'POST', headers: { prefer: 'respond-async' } });
    assert.equal(probeAsync.status, 202);
    assert.equal(probeAsync.headers.get('retry-after'), '2');
    const probeJob = (await probeAsync.json()) as { id: string; kind: string; status: string; startedAt: number };
    assert.equal(probeAsync.headers.get('location'), `/jobs/${encodeURIComponent(probeJob.id)}`);
    assert.equal(probeJob.kind, 'probe');
    assert.equal(probeJob.status, 'running');

    const runningView = (await (await baseFetch(`http://doctor/jobs/${encodeURIComponent(probeJob.id)}`)).json()) as { status: string };
    assert.equal(runningView.status, 'running');

    resolveProbeGate!();
    await app.waitIdle();
    const probeDone = (await (await baseFetch(`http://doctor/jobs/${encodeURIComponent(probeJob.id)}`)).json()) as {
      status: string; finishedAt?: number; result?: { probes: Array<{ name: string; status: string }> };
    };
    assert.equal(probeDone.status, 'succeeded');
    assert.equal(typeof probeDone.finishedAt, 'number');
    assert.equal(probeDone.result?.probes[0]?.name, 'provider:local');

    // Sync POST /probe still returns 200.
    assert.equal((await baseFetch('http://doctor/probe', { method: 'POST' })).status, 200);

    // Async POST /scan?async=true runs scan in background and populates incidents.
    const scanAsync = await baseFetch('http://doctor/scan?async=true&limit=10', { method: 'POST' });
    assert.equal(scanAsync.status, 202);
    assert.equal(scanAsync.headers.get('retry-after'), '2');
    const scanJob = (await scanAsync.json()) as { id: string; kind: string };
    assert.equal(scanJob.kind, 'scan');
    await app.waitIdle();
    const scanDone = (await (await baseFetch(`http://doctor/jobs/${encodeURIComponent(scanJob.id)}`)).json()) as {
      status: string; result?: { scanned: number; errors: number };
    };
    assert.equal(scanDone.status, 'succeeded');
    assert.deepEqual(scanDone.result, { scanned: 1, errors: 0 });

    // Failed async job records status='failed' and error message.
    failScanList = true;
    const failedScan = await baseFetch('http://doctor/scan?async=true', { method: 'POST' });
    assert.equal(failedScan.status, 202);
    const failedJob = (await failedScan.json()) as { id: string };
    await app.waitIdle();
    const failedDone = (await (await baseFetch(`http://doctor/jobs/${encodeURIComponent(failedJob.id)}`)).json()) as { status: string; error?: string };
    assert.equal(failedDone.status, 'failed');
    assert.match(failedDone.error ?? '', /HTTP 500/);
    failScanList = false;

    assert.equal((await baseFetch('http://doctor/jobs/missing')).status, 404);
    assert.equal((await baseFetch('http://doctor/jobs/missing', { method: 'POST' })).status, 405);

    // Cursor pagination on GET /incidents follows severity-first (severity_rank ASC, last_seen DESC, fingerprint ASC).
    const sevRank = (s: string) => (s === 'critical' ? 0 : s === 'warn' ? 1 : 2);
    const allIncidents = (await (await baseFetch('http://doctor/incidents')).json()) as {
      incidents: Array<{ fingerprint: string; severity: string; lastSeen: number }>;
      nextCursor?: string;
    };
    assert.equal(allIncidents.incidents.length, 4);
    assert.equal(allIncidents.nextCursor, undefined);
    // Verify critical incidents precede newer warn incidents (bash missing curl at ts=3000 is warn, criticals at ts=1000/2000).
    assert.equal(allIncidents.incidents[0]!.severity, 'critical');
    assert.equal(allIncidents.incidents.at(-1)!.severity, 'warn');

    const paged: Array<{ fingerprint: string; severity: string; lastSeen: number }> = [];
    let cur: string | undefined;
    let pages = 0;
    do {
      const qs = cur ? `?limit=2&cursor=${encodeURIComponent(cur)}` : '?limit=2';
      const pageRes = await baseFetch(`http://doctor/incidents${qs}`);
      assert.equal(pageRes.status, 200);
      const pageBody = (await pageRes.json()) as { incidents: Array<{ fingerprint: string; severity: string; lastSeen: number }>; nextCursor?: string };
      paged.push(...pageBody.incidents);
      cur = pageBody.nextCursor;
      pages++;
    } while (cur);
    assert.equal(pages, 2);
    assert.deepEqual(paged.map((i) => i.fingerprint), allIncidents.incidents.map((i) => i.fingerprint));
    for (let i = 1; i < paged.length; i++) {
      const prev = paged[i - 1]!;
      const curr = paged[i]!;
      const [pr, cr] = [sevRank(prev.severity), sevRank(curr.severity)];
      assert.ok(pr < cr || (pr === cr && (prev.lastSeen > curr.lastSeen || (prev.lastSeen === curr.lastSeen && prev.fingerprint < curr.fingerprint))));
    }
    assert.equal((await baseFetch('http://doctor/incidents?cursor=bogus')).status, 400);
    assert.equal((await baseFetch('http://doctor/incidents?cursor=')).status, 400);

    // Idempotency-Key on POST /investigate replays 202 + Idempotency-Replayed: true on match, 409 on payload mismatch.
    const fp = allIncidents.incidents[0]!.fingerprint;
    const inv1 = await baseFetch('http://doctor/investigate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'inv-key-1' },
      body: JSON.stringify({ fingerprint: fp }),
    });
    assert.equal(inv1.status, 202);
    assert.equal(inv1.headers.get('idempotency-replayed'), null);
    const inv1Body = (await inv1.json()) as { session: string; title: string };
    assert.equal(invCount, 1);

    const invReplay = await baseFetch('http://doctor/investigate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'inv-key-1' },
      body: JSON.stringify({ fingerprint: fp }),
    });
    assert.equal(invReplay.status, 202);
    assert.equal(invReplay.headers.get('idempotency-replayed'), 'true');
    assert.equal(invReplay.headers.get('location'), `/sessions/${encodeURIComponent(inv1Body.session)}`);
    assert.deepEqual(await invReplay.json(), inv1Body);
    assert.equal(invCount, 1);

    const invConflict = await baseFetch('http://doctor/investigate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'inv-key-1' },
      body: JSON.stringify({ fingerprint: allIncidents.incidents[1]!.fingerprint }),
    });
    assert.equal(invConflict.status, 409);
    assert.equal(invCount, 1);

    const badIdem = await baseFetch('http://doctor/investigate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': '   ' },
      body: JSON.stringify({}),
    });
    assert.equal(badIdem.status, 400);
  } finally {
    await app.stop();
  }
});

test('createDoctorApp deduplicates concurrent POST /investigate duplicates and returns 503 when all async job slots are running', async () => {
  let invCalls = 0;
  let releaseInv!: () => void;
  const invGate = new Promise<void>((r) => { releaseInv = r; });
  let releaseProbes!: () => void;
  const probeGate = new Promise<void>((r) => { releaseProbes = r; });

  const distFetch: typeof fetch = async (url) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (u.includes('/invocations')) {
      invCalls++;
      await invGate;
      return new Response(JSON.stringify({ submissionId: `sub-${invCalls}`, status: 'placed' }), { status: 202 });
    }
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  };

  const app = createDoctorApp(
    {
      settings: {},
      dbPath: ':memory:',
      distributorUrl: 'http://dist.local',
      fetch: distFetch,
      deployment: { providers: { local: { baseUrl: 'http://llm-swap:11436/v1', models: {} } }, extensions: {} } as never,
      env: {},
      subscribe: () => () => {},
      emit: () => {},
    },
    { probeFetch: async () => { await probeGate; return new Response('{}', { status: 200 }); }, now: () => 1700000010000, maxJobs: 2 },
  );
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  try {
    // Two concurrent duplicate POST /investigate requests with the same Idempotency-Key launch only 1 session.
    const reqInit: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'concurrent-key-1' },
      body: JSON.stringify({}),
    };
    const pending = Promise.all([baseFetch('http://doctor/investigate', reqInit), baseFetch('http://doctor/investigate', reqInit)]);
    await Promise.resolve();
    releaseInv();
    const [r1, r2] = await pending;
    assert.equal(invCalls, 1);
    assert.equal(r1.status, 202);
    assert.equal(r2.status, 202);
    assert.deepEqual(await r1.json(), await r2.json());
    const replayed = [r1.headers.get('idempotency-replayed'), r2.headers.get('idempotency-replayed')];
    assert.equal(replayed.filter((h) => h === 'true').length, 1);
    assert.equal(replayed.filter((h) => h === null).length, 1);

    // Filling all maxJobs slots with active running jobs answers 503 + Retry-After: 2 without evicting live jobs.
    const j1Res = await baseFetch('http://doctor/probe?async=true', { method: 'POST' });
    const j2Res = await baseFetch('http://doctor/probe?async=true', { method: 'POST' });
    assert.equal(j1Res.status, 202);
    assert.equal(j2Res.status, 202);
    const j1 = (await j1Res.json()) as { id: string };
    const j2 = (await j2Res.json()) as { id: string };

    const overloaded = await baseFetch('http://doctor/probe?async=true', { method: 'POST' });
    assert.equal(overloaded.status, 503);
    assert.equal(overloaded.headers.get('retry-after'), '2');
    assert.equal((await baseFetch(`http://doctor/jobs/${encodeURIComponent(j1.id)}`)).status, 200);
    assert.equal((await baseFetch(`http://doctor/jobs/${encodeURIComponent(j2.id)}`)).status, 200);

    // Once running jobs finish, completed slots are evicted cleanly for new jobs.
    releaseProbes();
    await app.waitIdle();
    const j3Res = await baseFetch('http://doctor/probe?async=true', { method: 'POST' });
    assert.equal(j3Res.status, 202);
    await app.waitIdle();
  } finally {
    await app.stop();
  }
});
