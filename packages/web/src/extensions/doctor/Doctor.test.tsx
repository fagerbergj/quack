import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DoctorCard } from './DoctorCard.tsx';
import { DoctorPage } from './DoctorPage.tsx';
import type { CleanupPreview, DoctorReportData, HealthSnapshot, Signal } from './api.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_SNAPSHOT: HealthSnapshot = {
  snapshotId: 'snap_1',
  runId: 'run_1',
  checkedAt: new Date(Date.now() - 240_000).toISOString(),
  overallStatus: 'unhealthy',
  counts: {
    checksTotal: 5,
    passing: 2,
    warning: 1,
    failing: 1,
    skipped: 1,
    activeSignals: 1,
    criticalSignals: 1,
    warningSignals: 0,
  },
  checks: [
    {
      id: 'integrations.github',
      name: 'GitHub App',
      group: 'integrations',
      status: 'failing',
      title: 'GitHub deliveries are being rejected',
      whyItMatters: 'Updates from GitHub will stop arriving until the webhook secret matches again.',
      checkedAt: new Date().toISOString(),
      durationMs: 120,
      evidence: [{ label: 'Status', value: 'HTTP 401' }],
      actions: [
        { type: 'open_settings', label: 'Fix in settings', settingsPath: '#/settings/extensions/github?field=webhookSecret' },
        { type: 'retest', label: 'Retest', checkId: 'integrations.github' },
      ],
      diagnosis: {
        outcome: 'still_failing',
        checkupId: 'chk_1',
        summary: 'The saved webhook secret does not match GitHub.',
        recommendation: 'Update the webhook secret in settings, then re-run this check.',
        investigatedAt: new Date().toISOString(),
      },
    },
    {
      id: 'runtime.disk',
      name: 'Disk usage',
      group: 'runtime',
      status: 'warning',
      title: 'Local storage is filling up',
      whyItMatters: 'New sessions may fail to save when storage runs out.',
      checkedAt: new Date().toISOString(),
      durationMs: 42,
      evidence: [{ label: 'Total /data', value: '24.5 GB' }],
      cleanup: { reclaimableBytes: 4_000_000_000, targetCount: 2 },
      actions: [
        { type: 'cleanup', label: 'Clean up', checkId: 'runtime.disk' },
        { type: 'retest', label: 'Retest', checkId: 'runtime.disk' },
      ],
    },
    {
      id: 'config.master-key',
      name: 'Master encryption key',
      group: 'config',
      status: 'passing',
      title: 'Master encryption key is active',
      passingDetail: 'Encryption key active (env, v1)',
      checkedAt: new Date().toISOString(),
      durationMs: 12,
      actions: [{ type: 'retest', label: 'Retest', checkId: 'config.master-key' }],
    },
    {
      id: 'integrations.automations',
      name: 'Automations',
      group: 'integrations',
      status: 'passing',
      title: 'Automations are active',
      passingDetail: 'Running (3 active automations)',
      checkedAt: new Date().toISOString(),
      durationMs: 18,
      actions: [{ type: 'retest', label: 'Retest', checkId: 'integrations.automations' }],
    },
    {
      id: 'runtime.docker',
      name: 'Docker gate',
      group: 'runtime',
      status: 'skipped',
      title: 'Docker session driver is not active',
      passingDetail: 'Process session driver active',
      checkedAt: new Date().toISOString(),
      durationMs: 1,
      actions: [{ type: 'retest', label: 'Retest', checkId: 'runtime.docker' }],
    },
  ],
  activeSignals: [
    {
      id: 'sig_1',
      fingerprint: 'provider.http_401:local',
      kind: 'provider.http_401',
      title: 'Model provider "local" rejected credentials',
      whyItMatters: 'Sessions using this provider will fail until credentials are updated.',
      severity: 'critical',
      state: 'active',
      source: 'provider',
      firstSeenAt: new Date(Date.now() - 3600_000).toISOString(),
      lastSeenAt: new Date(Date.now() - 600_000).toISOString(),
      occurrenceCount: 4,
      evidence: [{ label: 'Provider', value: 'local' }],
      actions: [
        { type: 'open_settings', label: 'Open model settings', settingsPath: '#/settings/models/local' },
        { type: 'dismiss', label: 'Dismiss', signalId: 'sig_1' },
      ],
    },
  ],
};

const HISTORY_SIGNAL: Signal = {
  id: 'sig_old',
  fingerprint: 'container.spawn:old',
  kind: 'container.spawn_failed',
  title: 'Container gate was briefly unavailable',
  whyItMatters: 'Containers could not start.',
  severity: 'warning',
  state: 'resolved',
  source: 'container',
  firstSeenAt: new Date(Date.now() - 86_400_000).toISOString(),
  lastSeenAt: new Date(Date.now() - 86_400_000).toISOString(),
  occurrenceCount: 1,
  actions: [{ type: 'dismiss', label: 'Dismiss', signalId: 'sig_old' }],
};

const PREVIEW: CleanupPreview = {
  id: 'cln_1',
  checkId: 'runtime.disk',
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  totalBytes: 4_000_000_000,
  targets: [
    { id: 'tgt_eval', path: 'eval-sessions/run-1', kind: 'eval-sessions', bytes: 2_600_000_000, reason: 'Completed evaluation session artifacts', lastUsedAt: new Date(Date.now() - 864_000_000).toISOString() },
    { id: 'tgt_work', path: 'abc123/workspace', kind: 'session-workdir', bytes: 1_400_000_000, reason: 'Stale workspace from finished session', lastUsedAt: new Date(Date.now() - 864_000_000).toISOString() },
  ],
};

function mockDoctorApi(snapshot: HealthSnapshot = SAMPLE_SNAPSHOT) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    if (url.includes('apps/doctor/status')) return new Response(JSON.stringify(snapshot), { status: 200 });
    if (url.includes('apps/doctor/checks/integrations.github/retest') && method === 'POST') {
      return new Response(JSON.stringify({
        check: { ...snapshot.checks[0]!, status: 'passing', title: 'GitHub App is connected', passingDetail: 'Connected', diagnosis: undefined },
        overallStatus: 'unhealthy',
        counts: { ...snapshot.counts, failing: 0, passing: 3 },
        checkedAt: new Date().toISOString(),
        snapshotId: 'snap_2',
      }), { status: 200 });
    }
    if (url.includes('apps/doctor/signals/sig_1/dismiss') && method === 'POST') {
      return new Response(JSON.stringify({
        signal: { ...snapshot.activeSignals[0]!, state: 'dismissed' },
        overallStatus: 'unhealthy',
        counts: { ...snapshot.counts, activeSignals: 0, criticalSignals: 0 },
      }), { status: 200 });
    }
    if (url.includes('apps/doctor/signals')) {
      return new Response(JSON.stringify({ items: [HISTORY_SIGNAL], nextCursor: null }), { status: 200 });
    }
    if (url.includes('apps/doctor/cleanups/preview') && method === 'POST') {
      return new Response(JSON.stringify(PREVIEW), { status: 200 });
    }
    if (url.includes('apps/doctor/cleanups/cln_1/confirm') && method === 'POST') {
      return new Response(JSON.stringify({
        id: 'clnj_1',
        previewId: 'cln_1',
        checkId: 'runtime.disk',
        status: 'running',
        totalTargets: PREVIEW.targets.length,
        completedTargets: 0,
        totalBytes: 4_000_000_000,
        reclaimedBytes: 0,
        deleted: [],
        startedAt: new Date().toISOString(),
      }), { status: 202 });
    }
    if (url.includes('apps/doctor/cleanups/jobs/clnj_1')) {
      return new Response(JSON.stringify({
        id: 'clnj_1',
        previewId: 'cln_1',
        checkId: 'runtime.disk',
        status: 'completed',
        totalTargets: PREVIEW.targets.length,
        completedTargets: PREVIEW.targets.length,
        totalBytes: 4_000_000_000,
        reclaimedBytes: 4_000_000_000,
        deleted: PREVIEW.targets,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        check: { ...snapshot.checks[1]!, status: 'passing', title: 'Disk usage is healthy', passingDetail: '4.1 GB used' },
        overallStatus: 'unhealthy',
        counts: { ...snapshot.counts, warning: 0, passing: 3 },
        checkedAt: new Date().toISOString(),
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });
}

describe('DoctorCard', () => {
  it('renders Doctor v2 checkup report status, counts, and diagnosis recommendations', () => {
    const report: DoctorReportData = {
      generatedAt: '2026-12-24T12:00:00Z',
      overallStatus: 'unhealthy',
      summary: 'GitHub webhook verification failed.',
      counts: SAMPLE_SNAPSHOT.counts,
      results: [{
        subjectType: 'check',
        subjectId: 'integrations.github',
        name: 'GitHub App',
        outcome: 'still_failing',
        summary: 'Webhook secret mismatch confirmed.',
        recommendation: 'Update the webhook secret in GitHub settings.',
      }],
    };
    render(<DoctorCard a={{ kind: 'doctor.report', version: 1, hash: 'h1', sealedAt: 1 }} report={report} />);
    expect(screen.getByText('unhealthy')).toBeInTheDocument();
    expect(screen.getByText('GitHub App')).toBeInTheDocument();
    expect(screen.getByText('Still failing')).toBeInTheDocument();
    expect(screen.getByText('Update the webhook secret in GitHub settings.')).toBeInTheDocument();
  });
});

describe('DoctorPage', () => {
  it('renders top status bar, attention cards with diagnosis drawer, quiet passing accordion, and signal history', async () => {
    mockDoctorApi();
    render(<DoctorPage />);

    await waitFor(() => expect(screen.getByText('Unhealthy')).toBeInTheDocument());
    expect(screen.getByText('GitHub deliveries are being rejected')).toBeInTheDocument();
    expect(screen.getByText('Local storage is filling up')).toBeInTheDocument();
    expect(screen.getByText('Model provider "local" rejected credentials')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Fix in settings' })).toHaveAttribute('href', '#/settings/extensions/github?field=webhookSecret');

    // Open Checkup diagnosis slide-over drawer
    fireEvent.click(screen.getByRole('button', { name: 'View checkup' }));
    const drawer = await screen.findByRole('dialog', { name: 'Checkup — GitHub App' });
    expect(within(drawer).getByText(/The saved webhook secret does not match GitHub/)).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close transcript' }));

    // Quiet passing checks accordion is collapsed by default, then expands cleanly
    expect(screen.queryByText('Encryption key active (env, v1)')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /2 checks passing/ }));
    expect(screen.getByText('Encryption key active (env, v1)')).toBeInTheDocument();
    expect(screen.getByText('Automations')).toBeInTheDocument();

    // Signal history expands and loads resolved/dismissed signals
    fireEvent.click(screen.getByRole('button', { name: /Signal history/ }));
    await waitFor(() => expect(screen.getByText('Container gate was briefly unavailable')).toBeInTheDocument());
  });

  it('supports single-check retest, signal dismissal, and 2-step storage cleanup modal', async () => {
    mockDoctorApi();
    render(<DoctorPage />);
    await waitFor(() => expect(screen.getByText('GitHub deliveries are being rejected')).toBeInTheDocument());

    // Retest GitHub check -> clears attention card
    fireEvent.click(screen.getByRole('button', { name: 'Retest GitHub App' }));
    await waitFor(() => expect(screen.queryByText('GitHub deliveries are being rejected')).not.toBeInTheDocument());

    // Dismiss active signal
    const attention = screen.getByRole('region', { name: 'Needs attention' });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss signal: Model provider "local" rejected credentials' }));
    await waitFor(() => expect(within(attention).queryByText('Model provider "local" rejected credentials')).not.toBeInTheDocument());

    // 2-step cleanup flow: preview -> continue -> confirm delete
    fireEvent.click(screen.getByRole('button', { name: 'Clean up' }));
    const modal = await screen.findByRole('dialog', { name: 'Clean up storage' });
    await waitFor(() => expect(within(modal).getByText('eval-sessions/run-1')).toBeInTheDocument());
    fireEvent.click(within(modal).getByRole('button', { name: 'Continue' }));
    expect(within(modal).getByText('Delete 2 items?')).toBeInTheDocument();
    fireEvent.click(within(modal).getByRole('button', { name: /Delete selected/ }));

    await waitFor(() => expect(screen.queryByText('Local storage is filling up')).not.toBeInTheDocument());
  });

  it('renders clean All healthy empty state when no checks or signals need attention', async () => {
    mockDoctorApi({
      ...SAMPLE_SNAPSHOT,
      overallStatus: 'healthy',
      counts: { checksTotal: 2, passing: 2, warning: 0, failing: 0, skipped: 0, activeSignals: 0, criticalSignals: 0, warningSignals: 0 },
      checks: SAMPLE_SNAPSHOT.checks.filter((c) => c.status === 'passing'),
      activeSignals: [],
    });
    render(<DoctorPage />);
    await waitFor(() => expect(screen.getByText('All healthy')).toBeInTheDocument());
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.getByText('All 2 checks passing')).toBeInTheDocument();
  });

  it('recovers cleanly when Run checks polling fails and re-enables button', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (url.includes('apps/doctor/status')) return new Response(JSON.stringify(SAMPLE_SNAPSHOT), { status: 200 });
      if (url.includes('apps/doctor/runs') && method === 'POST') {
        return new Response(JSON.stringify({ id: 'run_err', status: 'running', trigger: 'manual', startedAt: new Date().toISOString() }), { status: 202 });
      }
      if (url.includes('apps/doctor/runs/run_err')) return new Response(JSON.stringify({ detail: 'network drop' }), { status: 500 });
      return new Response('{}', { status: 404 });
    });

    render(<DoctorPage />);
    await waitFor(() => expect(screen.getByText('Unhealthy')).toBeInTheDocument());
    const runBtn = screen.getByRole('button', { name: 'Run checks' });
    fireEvent.click(runBtn);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('network drop'));
    expect(runBtn).not.toBeDisabled();
  });

  it('lets users cancel while cleanup preview is scanning and groups large target lists by category', async () => {
    let resolvePreview!: (res: Response) => void;
    const confirmedTargetIds: string[][] = [];
    const manyTargets = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `tgt_eval_${i}`,
        path: `eval-sessions/run-${i}`,
        kind: 'eval-sessions' as const,
        bytes: 1_000_000_000,
        reason: 'Completed evaluation session artifacts',
      })),
      {
        id: 'tgt_work_1',
        path: 'abc123/workspace',
        kind: 'session-workdir' as const,
        bytes: 2_000_000_000,
        reason: 'Stale workspace from finished session',
      },
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (url.includes('apps/doctor/status')) return new Response(JSON.stringify(SAMPLE_SNAPSHOT), { status: 200 });
      if (url.includes('apps/doctor/cleanups/preview') && method === 'POST') {
        return new Promise<Response>((resolve) => { resolvePreview = resolve; });
      }
      if (url.includes('apps/doctor/cleanups/cln_big/confirm') && method === 'POST') {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { targetIds: string[] };
        confirmedTargetIds.push(body.targetIds);
        return new Response(JSON.stringify({
          id: 'clnj_big',
          previewId: 'cln_big',
          checkId: 'runtime.disk',
          status: 'running',
          totalTargets: 10,
          completedTargets: 0,
          totalBytes: 10_000_000_000,
          reclaimedBytes: 0,
          deleted: [],
          startedAt: new Date().toISOString(),
        }), { status: 202 });
      }
      if (url.includes('apps/doctor/cleanups/jobs/clnj_big')) {
        return new Response(JSON.stringify({
          id: 'clnj_big',
          previewId: 'cln_big',
          checkId: 'runtime.disk',
          status: 'completed',
          totalTargets: 10,
          completedTargets: 10,
          totalBytes: 10_000_000_000,
          reclaimedBytes: 10_000_000_000,
          deleted: manyTargets.slice(0, 10),
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          check: { ...SAMPLE_SNAPSHOT.checks[1]!, status: 'passing', title: 'Disk usage is healthy', passingDetail: '2.0 GB used' },
          overallStatus: 'unhealthy',
          counts: { ...SAMPLE_SNAPSHOT.counts, warning: 0, passing: 3 },
          checkedAt: new Date().toISOString(),
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    render(<DoctorPage />);
    await waitFor(() => expect(screen.getByText('Local storage is filling up')).toBeInTheDocument());

    // Open modal and verify Cancel works while scanning.
    fireEvent.click(screen.getByRole('button', { name: 'Clean up' }));
    const scanningModal = await screen.findByRole('dialog', { name: 'Clean up storage' });
    fireEvent.click(within(scanningModal).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Clean up storage' })).not.toBeInTheDocument();

    // Reopen and resolve a large preview -> grouped by category rather than 11 flat hashes.
    fireEvent.click(screen.getByRole('button', { name: 'Clean up' }));
    const modal = await screen.findByRole('dialog', { name: 'Clean up storage' });
    resolvePreview(new Response(JSON.stringify({
      id: 'cln_big',
      checkId: 'runtime.disk',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      totalBytes: 12_000_000_000,
      targets: manyTargets,
    }), { status: 200 }));

    await waitFor(() => expect(within(modal).getByText(/Completed eval sessions/)).toBeInTheDocument());
    expect(within(modal).getByText(/Stale session workspaces/)).toBeInTheDocument();
    // Uncheck stale workspaces group, leave all 10 eval sessions selected, and confirm.
    fireEvent.click(within(modal).getByRole('checkbox', { name: /Stale session workspaces/ }));
    fireEvent.click(within(modal).getByRole('button', { name: 'Continue' }));
    expect(within(modal).getByText('Delete 10 items?')).toBeInTheDocument();
    fireEvent.click(within(modal).getByRole('button', { name: /Delete selected/ }));
    await waitFor(() => expect(confirmedTargetIds).toEqual([manyTargets.slice(0, 10).map((t) => t.id)]));
  });
});
