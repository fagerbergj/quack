import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DoctorCard } from './DoctorCard.tsx';
import { DoctorPage, summarizeExcerpt } from './DoctorPage.tsx';
import type { DoctorIncident, DoctorReportData } from './api.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const OPERATOR_INCIDENTS: DoctorIncident[] = [
  {
    fingerprint: 'fp_google',
    category: 'auth',
    audience: 'operator',
    severity: 'warn',
    tool: 'calendar_list',
    title: 'Google Calendar disconnected',
    sampleExcerpt: '401 invalid_grant token expired',
    firstSeen: 1000,
    lastSeen: Date.now() - 120_000,
    count: 1,
    sessionCount: 1,
    silentSuccessCount: 0,
    status: 'open',
    fixSessionKey: null,
  },
  {
    fingerprint: 'fp_exa',
    category: 'quota',
    audience: 'operator',
    severity: 'critical',
    tool: 'web_search',
    title: 'web_search: Quota exhausted',
    sampleExcerpt: '402 Payment Required',
    firstSeen: 1000,
    lastSeen: Date.now() - 60_000,
    count: 2,
    sessionCount: 2,
    silentSuccessCount: 1,
    status: 'open',
    fixSessionKey: null,
  },
];

const INTERNAL_INCIDENTS: DoctorIncident[] = [
  {
    fingerprint: 'fp_model',
    category: 'model_fault',
    audience: 'internal',
    severity: 'critical',
    tool: 'model',
    title: 'model: Model or compaction fault',
    sampleExcerpt: 'Compaction failed: Summarization hit the token limit',
    firstSeen: 1000,
    lastSeen: Date.now() - 30_000,
    count: 4,
    sessionCount: 3,
    silentSuccessCount: 0,
    status: 'open',
    fixSessionKey: null,
  },
];

describe('DoctorCard', () => {
  it('renders status, probes, collapsible evidence session link, and remediation command', () => {
    const report: DoctorReportData = {
      generatedAt: '2026-12-22T17:00:00Z',
      windowHours: 24,
      status: 'unhealthy',
      summary: 'Exa quota hit zero.',
      probes: [{ name: 'provider:local', status: 'ok', latencyMs: 14, detail: 'HTTP 200' }],
      findings: [{
        fingerprint: 'fp_1',
        severity: 'critical',
        category: 'quota',
        title: 'web_search: Quota or billing exhausted',
        diagnosis: 'Exa returned 402 Payment Required.',
        impact: { occurrences: 3, sessions: 2, silentSuccesses: 1, firstSeen: '2026-12-22T10:00:00Z', lastSeen: '2026-12-22T12:00:00Z' },
        evidence: [{ sessionKey: 'research:exa-1', tool: 'web_search', excerpt: 'Exa 402 Payment Required' }],
        remediation: { summary: 'Top off Exa credits.', command: 'open https://dashboard.exa.ai' },
      }],
    };
    render(<DoctorCard a={{ kind: 'doctor.report', version: 1, hash: 'h1', sealedAt: 1 }} report={report} />);
    expect(screen.getByText('unhealthy')).toBeInTheDocument();
    expect(screen.getByText('provider:local')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'research:exa-1' })).toHaveAttribute('href', '#/s/research%3Aexa-1');
    expect(screen.getByText('open https://dashboard.exa.ai')).toBeInTheDocument();
  });
});

describe('DoctorPage', () => {
  function mockDoctorFetch() {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('apps/doctor/probe') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          probes: [
            { name: 'provider:local', status: 'ok', latencyMs: 12, detail: 'HTTP 200' },
            { name: 'env:exa', status: 'error', detail: 'QUACK_EXA_API_KEY returned 402 insufficient credits' },
          ],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/summary')) {
        return new Response(JSON.stringify({
          scannedSessions: 5, silentSuccessSessions: 1, openTotal: 3, openCritical: 2, openWarn: 1, openOperator: 2, openInternal: 1, incidents: [],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/investigate') && init?.method === 'POST') {
        return new Response(JSON.stringify({ session: 'doctor:healthcheck-1', title: 'Doctor Healthcheck' }), { status: 202 });
      }
      if (url.includes('apps/doctor/incidents/fp_model/fix-pr') && init?.method === 'POST') {
        return new Response(JSON.stringify({ session: 'impl:doctor-fp_model', title: 'Fix: model: Model or compaction fault' }), { status: 202 });
      }
      if (url.includes('apps/doctor/incidents/fp_exa/ack') && init?.method === 'POST') {
        return new Response(JSON.stringify({ incident: { fingerprint: 'fp_exa', status: 'acknowledged' } }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents/fp_exa')) {
        return new Response(JSON.stringify({
          incident: OPERATOR_INCIDENTS[1],
          occurrences: [{ fingerprint: 'fp_exa', sessionKey: 'research:1', tool: 'web_search', excerpt: '402 Payment Required', outcome: 'succeeded', seenAt: 1000 }],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents')) {
        const list = url.includes('audience=internal') ? INTERNAL_INCIDENTS : OPERATOR_INCIDENTS;
        return new Response(JSON.stringify({ incidents: list }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
  }

  it('orders operator issues critical-first, shows contextual CTAs, expands probes, filters, acknowledges, and launches healthcheck', async () => {
    const fetchMock = mockDoctorFetch();
    render(<DoctorPage />);

    await waitFor(() => expect(screen.getByText('web_search: Quota exhausted')).toBeInTheDocument());
    expect(screen.getByText('Google Calendar disconnected')).toBeInTheDocument();

    // Severity-first ordering places critical web_search above warning Google Calendar.
    const operatorPanel = screen.getByRole('tabpanel');
    const items = within(operatorPanel).getAllByRole('listitem');
    const issueTitles = items.slice(0, 2).map((li) => li.textContent ?? '');
    expect(issueTitles[0]).toContain('web_search: Quota exhausted');
    expect(issueTitles[1]).toContain('Google Calendar disconnected');

    // Contextual verb+object CTAs appear directly on operator rows with severity-weighted styling.
    const apiKeyBtn = screen.getByRole('button', { name: 'Update API key' });
    expect(apiKeyBtn.className).toContain('bg-ink');
    const googleLink = screen.getByRole('link', { name: 'Reconnect Google' });
    expect(googleLink).toHaveAttribute('href', '#/settings/extensions/google');
    expect(googleLink.className).toContain('bg-surface');

    // Expandable live probe row reveals full detail and contextual remediation link on tap/click.
    const exaProbeBtn = screen.getByRole('button', { name: /Exa web search/i });
    expect(exaProbeBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(exaProbeBtn);
    expect(exaProbeBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/env:exa · Error/)).toBeInTheDocument();

    // Healthy probes collapse into a single expandable summary strip while failing probes remain visible.
    expect(screen.queryByRole('button', { name: /Local models/i })).not.toBeInTheDocument();
    const healthyStrip = screen.getByRole('button', { name: /1 healthy · local/i });
    expect(healthyStrip).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(healthyStrip);
    expect(healthyStrip).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: /Local models/i })).toBeInTheDocument();

    // Filter panel holds status, severity, and search behind the funnel icon button.
    expect(screen.queryByPlaceholderText('Search issues…')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Incident status' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(screen.getByPlaceholderText('Search issues…')).toBeInTheDocument();
    const statusGroup = screen.getByRole('group', { name: 'Incident status' });
    fireEvent.click(within(statusGroup).getByRole('button', { name: 'Acknowledged' }));
    fireEvent.click(screen.getByRole('button', { name: 'Filter (1 active)' }));
    const statusChip = screen.getByRole('button', { name: 'Remove filter: Status: Acknowledged' });
    expect(statusChip).toBeInTheDocument();
    fireEvent.click(statusChip);
    expect(screen.queryByRole('button', { name: 'Remove filter: Status: Acknowledged' })).not.toBeInTheDocument();

    // Clicking the issue row expands evidence, affected session link, and lifecycle actions.
    fireEvent.click(screen.getByText('web_search: Quota exhausted'));
    await waitFor(() => expect(screen.getByRole('link', { name: 'research:1' })).toHaveAttribute('href', '#/s/research%3A1'));

    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('apps/doctor/incidents/fp_exa/ack'), expect.objectContaining({ method: 'POST' })));

    fireEvent.click(screen.getByRole('button', { name: 'Run healthcheck' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('apps/doctor/investigate'), expect.objectContaining({ method: 'POST' })));
  });

  it('supports keyboard tab switching to Internal defects and transitions Open PR to fix -> Fix in progress', async () => {
    const fetchMock = mockDoctorFetch();
    render(<DoctorPage />);

    const opTab = await screen.findByRole('tab', { name: /Operator health/i });
    const intTab = screen.getByRole('tab', { name: /Internal defects/i });
    expect(opTab).toHaveAttribute('aria-selected', 'true');
    expect(opTab).toHaveAttribute('aria-controls', 'doctor-panel-operator');
    expect(intTab).toHaveAttribute('aria-selected', 'false');
    expect(intTab).not.toHaveAttribute('aria-controls');
    expect(within(intTab).getByText('1')).toBeInTheDocument();

    // ArrowRight switches from Operator health to Internal defects per WAI-ARIA APG tabs.
    fireEvent.keyDown(opTab, { key: 'ArrowRight' });
    expect(intTab).toHaveAttribute('aria-selected', 'true');
    expect(intTab).toHaveAttribute('aria-controls', 'doctor-panel-internal');
    expect(opTab).not.toHaveAttribute('aria-controls');
    await waitFor(() => expect(screen.getByText('model: Model or compaction fault')).toBeInTheDocument());
    expect(screen.queryByText('Live probes')).not.toBeInTheDocument();

    const fixBtn = screen.getByRole('button', { name: 'Open PR to fix' });
    fireEvent.click(fixBtn);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('apps/doctor/incidents/fp_model/fix-pr'), expect.objectContaining({ method: 'POST' })));

    const progressLink = await screen.findByRole('link', { name: 'Fix in progress' });
    expect(progressLink).toHaveAttribute('href', '#/s/impl%3Adoctor-fp_model');
  });

  it('routes auth and non-Exa quota incidents to Secrets even when excerpt mentions model', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('apps/doctor/probe') && init?.method === 'POST') return new Response(JSON.stringify({ probes: [] }), { status: 200 });
      if (url.includes('apps/doctor/summary')) {
        return new Response(JSON.stringify({
          scannedSessions: 2, silentSuccessSessions: 0, openTotal: 2, openCritical: 2, openWarn: 0, openOperator: 2, openInternal: 0, incidents: [],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents')) {
        return new Response(JSON.stringify({
          incidents: [
            {
              fingerprint: 'fp_auth_model',
              category: 'auth',
              audience: 'operator',
              severity: 'critical',
              tool: 'api_call',
              title: 'Anthropic API key expired',
              sampleExcerpt: '401 Unauthorized calling model claude-sonnet',
              firstSeen: 1000,
              lastSeen: 2000,
              count: 1,
              sessionCount: 1,
              silentSuccessCount: 0,
              status: 'open',
              fixSessionKey: null,
            },
            {
              fingerprint: 'fp_quota_other',
              category: 'quota',
              audience: 'operator',
              severity: 'warn',
              tool: 'openai_image',
              title: 'OpenAI billing limit reached',
              sampleExcerpt: '402 Payment Required for image model',
              firstSeen: 1000,
              lastSeen: 1500,
              count: 1,
              sessionCount: 1,
              silentSuccessCount: 0,
              status: 'open',
              fixSessionKey: null,
            },
          ],
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<DoctorPage />);
    await waitFor(() => expect(screen.getByText('Anthropic API key expired')).toBeInTheDocument());
    const buttons = screen.getAllByRole('button', { name: 'Update API key' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Update API key' });
    expect(await within(dialog).findByRole('link', { name: 'Open full Settings →' })).toHaveAttribute('href', '#/settings/secrets');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens inline Quick-Fix modal for extension secrets, saves via PATCH, and re-runs live probes', async () => {
    let probeCount = 0;
    const patches: Array<{ url: string; body: unknown }> = [];
    const configSnapshot = {
      onboardingNeeded: false,
      general: { defaultPermissions: 'auto' },
      providers: [],
      extensions: [
        {
          name: 'research',
          description: 'Web research',
          loaded: true,
          schema: [
            { key: 'exaApiKey', label: 'Exa API key', description: 'API key for Exa web search', kind: 'secret', required: true },
          ],
          values: {},
          secrets: { exaApiKey: { source: 'stored', hint: 'exa-••••1234', updatedAt: '2026-12-01T00:00:00Z' } },
          missingRequired: [],
        },
      ],
      secrets: [],
      masterKey: { source: 'auto', keyVersion: 1 },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('apps/doctor/probe') && init?.method === 'POST') {
        probeCount += 1;
        return new Response(JSON.stringify({
          probes: [
            { name: 'env:exa', status: probeCount > 1 ? 'ok' : 'error', detail: probeCount > 1 ? 'Configured' : '402 insufficient credits' },
          ],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/summary')) {
        return new Response(JSON.stringify({
          scannedSessions: 5, silentSuccessSessions: 0, openTotal: 1, openCritical: 1, openWarn: 0, openOperator: 1, openInternal: 0, incidents: [],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents')) {
        return new Response(JSON.stringify({ incidents: [OPERATOR_INCIDENTS[1]] }), { status: 200 });
      }
      if (url.endsWith('config/extensions/research') && init?.method === 'PATCH') {
        patches.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('config')) {
        return new Response(JSON.stringify(configSnapshot), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<DoctorPage />);
    const fixBtn = await screen.findByRole('button', { name: 'Update API key' });
    fireEvent.click(fixBtn);

    const dialog = await screen.findByRole('dialog', { name: 'Update API key' });
    const secretInput = await within(dialog).findByLabelText(/Exa API key/, { selector: 'input' });
    expect(within(dialog).getByRole('link', { name: 'Open full Settings →' })).toHaveAttribute('href', '#/settings/extensions/research?field=exaApiKey');

    fireEvent.change(secretInput, { target: { value: 'exa-new-secret-9999' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save & re-check' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(patches).toEqual([
      { url: 'config/extensions/research', body: { secrets: { exaApiKey: { source: 'stored', value: 'exa-new-secret-9999' } } } },
    ]);
    expect(probeCount).toBe(2);
    expect(await screen.findByRole('button', { name: /1 healthy · exa/i })).toBeInTheDocument();
  });

  it('opens Quick-Fix modal for general secrets incidents and saves via PUT /config/secrets/:scope/:key', async () => {
    const secretPuts: Array<{ url: string; body: unknown }> = [];
    let probeCount = 0;
    const configSnapshot = {
      onboardingNeeded: false,
      general: { defaultPermissions: 'auto' },
      providers: [],
      extensions: [],
      secrets: [
        { scope: 'provider:openai', key: 'apiKey', label: 'OpenAI API key', usedBy: 'OpenAI', ref: { source: 'stored', hint: 'sk-••••1111', updatedAt: '2026-12-01T00:00:00Z' } },
        { scope: 'provider:anthropic', key: 'apiKey', label: 'Anthropic API key', usedBy: 'Anthropic', ref: { source: 'stored', hint: 'sk-••••2222', updatedAt: '2026-12-01T00:00:00Z' } },
      ],
      masterKey: { source: 'auto', keyVersion: 1 },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('apps/doctor/probe') && init?.method === 'POST') {
        probeCount += 1;
        return new Response(JSON.stringify({ probes: [] }), { status: 200 });
      }
      if (url.includes('apps/doctor/summary')) {
        return new Response(JSON.stringify({
          scannedSessions: 1, silentSuccessSessions: 0, openTotal: 1, openCritical: 1, openWarn: 0, openOperator: 1, openInternal: 0, incidents: [],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents')) {
        return new Response(JSON.stringify({
          incidents: [{
            fingerprint: 'fp_anth',
            category: 'auth',
            audience: 'operator',
            severity: 'critical',
            tool: 'api_call',
            title: 'Anthropic API key expired',
            sampleExcerpt: '401 Unauthorized calling Anthropic',
            firstSeen: 1000,
            lastSeen: 2000,
            count: 1,
            sessionCount: 1,
            silentSuccessCount: 0,
            status: 'open',
            fixSessionKey: null,
          }],
        }), { status: 200 });
      }
      if (url.includes('config/secrets/') && init?.method === 'PUT') {
        secretPuts.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('config')) {
        return new Response(JSON.stringify(configSnapshot), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<DoctorPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update API key' }));
    const dialog = await screen.findByRole('dialog', { name: 'Update API key' });
    // Auto-selects the Anthropic secret based on incident title/excerpt.
    const input = await within(dialog).findByLabelText('Anthropic API key', { selector: 'input' });
    fireEvent.change(input, { target: { value: 'sk-ant-fresh-key' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save & re-check' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(secretPuts).toEqual([
      { url: 'config/secrets/provider%3Aanthropic/apiKey', body: { source: 'stored', value: 'sk-ant-fresh-key' } },
    ]);
    expect(probeCount).toBe(2);
  });

  it('collapses all healthy probes into a single expandable summary strip even when every probe passes', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('apps/doctor/probe') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          probes: [
            { name: 'provider:local', status: 'ok', latencyMs: 11, detail: 'HTTP 200' },
            { name: 'env:exa', status: 'ok', detail: 'set (env presence only)' },
            { name: 'env:github', status: 'ok', detail: 'set (env presence only)' },
            { name: 'env:google', status: 'ok', detail: 'set (env presence only)' },
            { name: 'env:remarkable', status: 'ok', detail: 'set (env presence only)' },
          ],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/summary')) {
        return new Response(JSON.stringify({
          scannedSessions: 10, silentSuccessSessions: 0, openTotal: 0, openCritical: 0, openWarn: 0, openOperator: 0, openInternal: 0,
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents')) {
        return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<DoctorPage />);
    const strip = await screen.findByRole('button', { name: /5 healthy · local, exa, github, google, remarkable/i });
    expect(strip).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: /Exa web search/i })).not.toBeInTheDocument();

    fireEvent.click(strip);
    expect(strip).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: /^Local models/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Exa web search/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^GitHub/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Google/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^reMarkable/i })).toBeInTheDocument();
  });
});

describe('summarizeExcerpt', () => {
  it('condenses git identity, missing command, module errors, judge scores, and tracebacks', () => {
    expect(summarizeExcerpt('fatal: Author identity unknown\n*** Please tell me who you are.')).toBe('Git user.name and user.email are not configured in the sandbox.');
    expect(summarizeExcerpt('/bin/bash: line 1: rg: command not found')).toBe('rg: command not found');
    expect(summarizeExcerpt("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'foo' imported from /app/x.ts")).toBe("Cannot find package 'foo'");
    expect(summarizeExcerpt('Not delivered; github.pr v2: 67% (2/3), failed missing tests')).toBe('github.pr scored 67% — failed missing tests');
    expect(summarizeExcerpt('sleeper.cards v1: 50% (1/2), failed: - missed bye_coverage (2): open hole')).toBe('Scored 50% — open hole');
    expect(summarizeExcerpt('Traceback (most recent call last):\n  File "a.py", line 1\nValueError: bad input')).toBe('ValueError: bad input');
    expect(summarizeExcerpt('Traceback (most recent call last):\n  File "a.py", line 1')).toBe('Python script raised an unhandled exception (expand for traceback).');
    expect(summarizeExcerpt('```json\n{"big":true}\n```\nPlain failure message')).toBe('Plain failure message');
  });
});
