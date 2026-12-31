import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonRes } from '../../test-harness.ts';
import type { CleanupPreview, DoctorReportData, HealthSnapshot, Signal } from './api.ts';
import { DoctorCard } from './DoctorCard.tsx';
import { DoctorPage } from './DoctorPage.tsx';

afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const nowIso = (deltaMs = 0) => new Date(Date.now() + deltaMs).toISOString();

const SAMPLE_SNAPSHOT: HealthSnapshot = {
  snapshotId: 'snap_1', runId: 'run_1', checkedAt: nowIso(-240_000), overallStatus: 'unhealthy',
  counts: { checksTotal: 5, passing: 2, warning: 1, failing: 1, skipped: 1, activeSignals: 1, criticalSignals: 1, warningSignals: 0 },
  checks: [
    {
      id: 'integrations.github', name: 'GitHub App', group: 'integrations', status: 'failing',
      title: 'GitHub deliveries are being rejected', whyItMatters: 'Updates from GitHub will stop arriving until the webhook secret matches again.',
      checkedAt: nowIso(), durationMs: 120, evidence: [{ label: 'Status', value: 'HTTP 401' }],
      actions: [{ type: 'open_settings', label: 'Fix in settings', settingsPath: '#/settings/extensions/github?field=webhookSecret' }, { type: 'retest', label: 'Retest', checkId: 'integrations.github' }],
      diagnosis: { outcome: 'still_failing', checkupId: 'chk_1', summary: 'The saved webhook secret does not match GitHub.', recommendation: 'Update the webhook secret in settings, then re-run this check.', investigatedAt: nowIso() },
    },
    {
      id: 'runtime.disk', name: 'Disk usage', group: 'runtime', status: 'warning',
      title: 'Local storage is filling up', whyItMatters: 'New sessions may fail to save when storage runs out.',
      checkedAt: nowIso(), durationMs: 42, evidence: [{ label: 'Total /data', value: '24.5 GB' }],
      cleanup: { reclaimableBytes: 4_000_000_000, targetCount: 2 },
      actions: [{ type: 'cleanup', label: 'Clean up', checkId: 'runtime.disk' }, { type: 'retest', label: 'Retest', checkId: 'runtime.disk' }],
    },
    { id: 'config.master-key', name: 'Master encryption key', group: 'config', status: 'passing', title: 'Master encryption key is active', passingDetail: 'Encryption key active (env, v1)', checkedAt: nowIso(), durationMs: 12, actions: [{ type: 'retest', label: 'Retest', checkId: 'config.master-key' }] },
    { id: 'integrations.automations', name: 'Automations', group: 'integrations', status: 'passing', title: 'Automations are active', passingDetail: 'Running (3 active automations)', checkedAt: nowIso(), durationMs: 18, actions: [{ type: 'retest', label: 'Retest', checkId: 'integrations.automations' }] },
    { id: 'runtime.docker', name: 'Docker gate', group: 'runtime', status: 'skipped', title: 'Docker session driver is not active', passingDetail: 'Process session driver active', checkedAt: nowIso(), durationMs: 1, actions: [{ type: 'retest', label: 'Retest', checkId: 'runtime.docker' }] },
  ],
  activeSignals: [{
    id: 'sig_1', fingerprint: 'provider.http_401:local', kind: 'provider.http_401', title: 'Model provider "local" rejected credentials',
    whyItMatters: 'Sessions using this provider will fail until credentials are updated.', severity: 'critical', state: 'active', source: 'provider',
    firstSeenAt: nowIso(-3600_000), lastSeenAt: nowIso(-600_000), occurrenceCount: 4, evidence: [{ label: 'Provider', value: 'local' }],
    actions: [{ type: 'open_settings', label: 'Open model settings', settingsPath: '#/settings/models/local' }, { type: 'dismiss', label: 'Dismiss', signalId: 'sig_1' }],
  }],
};

const HISTORY_SIGNAL: Signal = {
  id: 'sig_old', fingerprint: 'container.spawn:old', kind: 'container.spawn_failed', title: 'Container gate was briefly unavailable',
  whyItMatters: 'Containers could not start.', severity: 'warning', state: 'resolved', source: 'container',
  firstSeenAt: nowIso(-86_400_000), lastSeenAt: nowIso(-86_400_000), occurrenceCount: 1, actions: [{ type: 'dismiss', label: 'Dismiss', signalId: 'sig_old' }],
};

const PREVIEW: CleanupPreview = {
  id: 'cln_1', checkId: 'runtime.disk', expiresAt: nowIso(600_000), totalBytes: 4_000_000_000,
  targets: [
    { id: 'tgt_eval', path: 'eval-sessions/run-1', kind: 'eval-sessions', bytes: 2_600_000_000, reason: 'Completed evaluation session artifacts', lastUsedAt: nowIso(-864_000_000) },
    { id: 'tgt_work', path: 'abc123/workspace', kind: 'session-workdir', bytes: 1_400_000_000, reason: 'Stale workspace from finished session', lastUsedAt: nowIso(-864_000_000) },
  ],
};

function stubDoctor(handler: (url: string, method: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init?.method ?? 'GET', init);
  });
}

function mockDoctorApi(snapshot: HealthSnapshot = SAMPLE_SNAPSHOT) {
  return stubDoctor((url, method) => {
    if (url.includes('apps/doctor/status')) return jsonRes(snapshot);
    if (url.includes('apps/doctor/checks/integrations.github/retest') && method === 'POST') {
      return jsonRes({ check: { ...snapshot.checks[0]!, status: 'passing', title: 'GitHub App is connected', passingDetail: 'Connected', diagnosis: undefined }, overallStatus: 'unhealthy', counts: { ...snapshot.counts, failing: 0, passing: 3 }, checkedAt: nowIso(), snapshotId: 'snap_2' });
    }
    if (url.includes('apps/doctor/signals/sig_1/dismiss') && method === 'POST') {
      return jsonRes({ signal: { ...snapshot.activeSignals[0]!, state: 'dismissed' }, overallStatus: 'unhealthy', counts: { ...snapshot.counts, activeSignals: 0, criticalSignals: 0 } });
    }
    if (url.includes('apps/doctor/signals')) return jsonRes({ items: [HISTORY_SIGNAL], nextCursor: null });
    if (url.includes('apps/doctor/cleanups/preview') && method === 'POST') return jsonRes(PREVIEW);
    if (url.includes('apps/doctor/cleanups/cln_1/confirm') && method === 'POST') {
      return jsonRes({ id: 'clnj_1', previewId: 'cln_1', checkId: 'runtime.disk', status: 'running', totalTargets: 2, completedTargets: 0, totalBytes: 4_000_000_000, reclaimedBytes: 0, deleted: [], startedAt: nowIso() }, 202);
    }
    if (url.includes('apps/doctor/cleanups/jobs/clnj_1')) {
      return jsonRes({ id: 'clnj_1', previewId: 'cln_1', checkId: 'runtime.disk', status: 'completed', totalTargets: 2, completedTargets: 2, totalBytes: 4_000_000_000, reclaimedBytes: 4_000_000_000, deleted: PREVIEW.targets, startedAt: nowIso(), completedAt: nowIso(), check: { ...snapshot.checks[1]!, status: 'passing', title: 'Disk usage is healthy', passingDetail: '4.1 GB used' }, overallStatus: 'unhealthy', counts: { ...snapshot.counts, warning: 0, passing: 3 }, checkedAt: nowIso() });
    }
    return jsonRes({}, 404);
  });
}

describe('DoctorCard', () => {
  it('renders Doctor v2 checkup report status, counts, and diagnosis recommendations', () => {
    const report: DoctorReportData = {
      generatedAt: '2026-12-24T12:00:00Z', overallStatus: 'unhealthy', summary: 'GitHub webhook verification failed.', counts: SAMPLE_SNAPSHOT.counts,
      results: [{ subjectType: 'check', subjectId: 'integrations.github', name: 'GitHub App', outcome: 'still_failing', summary: 'Webhook secret mismatch confirmed.', recommendation: 'Update the webhook secret in GitHub settings.' }],
    };
    render(<DoctorCard a={{ kind: 'doctor.report', version: 1, hash: 'h1', sealedAt: 1 }} report={report} />);
    for (const t of ['unhealthy', 'GitHub App', 'Update the webhook secret in GitHub settings.']) expect(screen.getByText(t)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Still failing' })).toBeInTheDocument();
  });
});

describe('DoctorPage', () => {
  it('renders top status bar, attention cards with diagnosis drawer, quiet passing accordion, and signal history', async () => {
    mockDoctorApi();
    render(<DoctorPage />);
    await waitFor(() => expect(screen.getByText('Unhealthy')).toBeInTheDocument());
    for (const t of ['GitHub deliveries are being rejected', 'Local storage is filling up', 'Model provider "local" rejected credentials']) expect(screen.getByText(t)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Fix in settings' })).toHaveAttribute('href', '#/settings/extensions/github?field=webhookSecret');

    fireEvent.click(screen.getByRole('button', { name: 'View checkup' }));
    const drawer = await screen.findByRole('dialog', { name: 'Checkup — GitHub App' });
    expect(within(drawer).getByText(/The saved webhook secret does not match GitHub/)).toBeInTheDocument();
    expect(within(drawer).getByRole('img', { name: 'Still failing' })).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close transcript' }));

    expect(screen.queryByText('Encryption key active (env, v1)')).not.toBeInTheDocument();
    const passingBtn = screen.getByRole('button', { name: /2 checks passing/ });
    expect(passingBtn).toHaveTextContent('3 groups');
    fireEvent.click(passingBtn);
    expect(screen.getByText('Encryption key active (env, v1)')).toBeInTheDocument();
    expect(screen.getByText('Automations')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Signal history/ }));
    await waitFor(() => expect(screen.getByText('Container gate was briefly unavailable')).toBeInTheDocument());
  });

  it('supports single-check retest, signal dismissal, and 2-step storage cleanup modal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockDoctorApi();
    render(<DoctorPage />);
    await tick();
    expect(screen.getByText('GitHub deliveries are being rejected')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retest GitHub App' }));
    await tick();
    expect(screen.queryByText('GitHub deliveries are being rejected')).not.toBeInTheDocument();

    const attention = screen.getByRole('region', { name: 'Needs attention' });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss signal: Model provider "local" rejected credentials' }));
    await tick();
    expect(within(attention).queryByText('Model provider "local" rejected credentials')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Clean up' }));
    await tick();
    const modal = screen.getByRole('dialog', { name: 'Clean up storage' });
    expect(within(modal).getByText('run-1')).toHaveAttribute('title', 'eval-sessions/run-1');
    fireEvent.click(within(modal).getByRole('button', { name: 'Continue' }));
    expect(within(modal).getByText('Delete 2 items?')).toBeInTheDocument();
    fireEvent.click(within(modal).getByRole('button', { name: /Delete selected/ }));
    await tick();
    await tick(400);
    expect(screen.queryByText('Local storage is filling up')).not.toBeInTheDocument();
  });

  it('renders clean All healthy empty state when no checks or signals need attention', async () => {
    mockDoctorApi({
      ...SAMPLE_SNAPSHOT, overallStatus: 'healthy',
      counts: { checksTotal: 2, passing: 2, warning: 0, failing: 0, skipped: 0, activeSignals: 0, criticalSignals: 0, warningSignals: 0 },
      checks: SAMPLE_SNAPSHOT.checks.filter((c) => c.status === 'passing'), activeSignals: [],
    });
    render(<DoctorPage />);
    await waitFor(() => expect(screen.getByText('All healthy')).toBeInTheDocument());
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.getByText('All 2 checks passing')).toBeInTheDocument();
  });

  it('recovers cleanly when Run checks polling fails and re-enables button', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubDoctor((url, method) => {
      if (url.includes('apps/doctor/status')) return jsonRes(SAMPLE_SNAPSHOT);
      if (url.includes('apps/doctor/runs') && method === 'POST') return jsonRes({ id: 'run_err', status: 'running', trigger: 'manual', startedAt: nowIso() }, 202);
      if (url.includes('apps/doctor/runs/run_err')) return jsonRes({ detail: 'network drop' }, 500);
      return jsonRes({}, 404);
    });
    render(<DoctorPage />);
    await tick();
    expect(screen.getByText('Unhealthy')).toBeInTheDocument();
    const runBtn = screen.getByRole('button', { name: 'Run checks' });
    fireEvent.click(runBtn);
    await tick();
    await tick(400);
    expect(screen.getByRole('alert')).toHaveTextContent('network drop');
    expect(runBtn).not.toBeDisabled();
  });

  it('lets users cancel while cleanup preview is scanning and groups large target lists by category', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let resolvePreview!: (res: Response) => void;
    const confirmedTargetIds: string[][] = [];
    const manyTargets = [
      ...Array.from({ length: 10 }, (_, i) => ({ id: `tgt_eval_${i}`, path: `eval-sessions/run-${i}`, kind: 'eval-sessions' as const, bytes: 1_000_000_000, reason: 'Completed evaluation session artifacts' })),
      { id: 'tgt_work_1', path: 'abc123/workspace', kind: 'session-workdir' as const, bytes: 2_000_000_000, reason: 'Stale workspace from finished session' },
    ];
    stubDoctor((url, method, init) => {
      if (url.includes('apps/doctor/status')) return jsonRes(SAMPLE_SNAPSHOT);
      if (url.includes('apps/doctor/cleanups/preview') && method === 'POST') return new Promise<Response>((r) => { resolvePreview = r; });
      if (url.includes('apps/doctor/cleanups/cln_big/confirm') && method === 'POST') {
        confirmedTargetIds.push((JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { targetIds: string[] }).targetIds);
        return jsonRes({ id: 'clnj_big', previewId: 'cln_big', checkId: 'runtime.disk', status: 'running', totalTargets: 10, completedTargets: 0, totalBytes: 10_000_000_000, reclaimedBytes: 0, deleted: [], startedAt: nowIso() }, 202);
      }
      if (url.includes('apps/doctor/cleanups/jobs/clnj_big')) {
        return jsonRes({ id: 'clnj_big', previewId: 'cln_big', checkId: 'runtime.disk', status: 'completed', totalTargets: 10, completedTargets: 10, totalBytes: 10_000_000_000, reclaimedBytes: 10_000_000_000, deleted: manyTargets.slice(0, 10), startedAt: nowIso(), completedAt: nowIso(), check: { ...SAMPLE_SNAPSHOT.checks[1]!, status: 'passing', title: 'Disk usage is healthy', passingDetail: '2.0 GB used' }, overallStatus: 'unhealthy', counts: { ...SAMPLE_SNAPSHOT.counts, warning: 0, passing: 3 }, checkedAt: nowIso() });
      }
      return jsonRes({}, 404);
    });

    render(<DoctorPage />);
    await tick();
    expect(screen.getByText('Local storage is filling up')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Clean up' }));
    const scanningModal = screen.getByRole('dialog', { name: 'Clean up storage' });
    fireEvent.click(within(scanningModal).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Clean up storage' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Clean up' }));
    const modal = screen.getByRole('dialog', { name: 'Clean up storage' });
    resolvePreview(jsonRes({ id: 'cln_big', checkId: 'runtime.disk', expiresAt: nowIso(600_000), totalBytes: 12_000_000_000, targets: manyTargets }));
    await tick();

    expect(within(modal).getByText(/Completed eval sessions/)).toBeInTheDocument();
    expect(within(modal).getByText('Old files safe to remove — active sessions are untouched.')).toBeInTheDocument();
    expect(within(modal).getByText(/Stale session workspaces/)).toBeInTheDocument();
    fireEvent.click(within(modal).getByRole('checkbox', { name: /Stale session workspaces/ }));
    expect(within(modal).getByText('None selected')).toBeInTheDocument();
    fireEvent.click(within(modal).getByRole('button', { name: 'Continue' }));
    expect(within(modal).getByText('Delete 10 items?')).toBeInTheDocument();
    fireEvent.click(within(modal).getByRole('button', { name: /Delete selected/ }));
    await tick();
    await tick(400);
    expect(confirmedTargetIds).toEqual([manyTargets.slice(0, 10).map((t) => t.id)]);
    expect(screen.queryByText('Local storage is filling up')).not.toBeInTheDocument();
  });

  it('retries multiple startup 503 responses with backoff and surfaces an error after exhausting retries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let statusCalls = 0;
    stubDoctor((url) => {
      if (url.includes('apps/doctor/status')) {
        statusCalls += 1;
        return statusCalls <= 2 ? jsonRes({ error: 'starting' }, 503) : jsonRes(SAMPLE_SNAPSHOT);
      }
      return jsonRes({}, 404);
    });

    const first = render(<DoctorPage />);
    expect(screen.getByText('Checking…')).toBeInTheDocument();
    await act(async () => { await Promise.resolve(); });
    expect(statusCalls).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(statusCalls).toBe(2);
    expect(screen.getByText('Checking…')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(statusCalls).toBe(3);
    expect(screen.getByText('Unhealthy')).toBeInTheDocument();
    first.unmount();

    let always503Calls = 0;
    stubDoctor((url) => {
      if (url.includes('apps/doctor/status')) { always503Calls += 1; return jsonRes({ error: 'starting' }, 503); }
      return jsonRes({}, 404);
    });
    render(<DoctorPage />);
    await act(async () => { await Promise.resolve(); });
    for (const ms of [1000, 2000, 3000, 4000, 5000]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    }
    expect(always503Calls).toBe(6);
    expect(screen.getByRole('alert')).toHaveTextContent(/still starting up/i);
    expect(screen.getByText('Not checked')).toBeInTheDocument();
    expect(screen.queryByText('Checking…')).toBeNull();
  });
});
