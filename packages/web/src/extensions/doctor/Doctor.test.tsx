import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DoctorCard } from './DoctorCard.tsx';
import { DoctorPage } from './DoctorPage.tsx';
import type { DoctorReportData } from './api.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('DoctorCard', () => {
  it('renders status, probes, evidence session link, and remediation command', () => {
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
  it('loads open incidents, expands evidence, and acknowledges an incident', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('apps/doctor/summary')) {
        return new Response(JSON.stringify({ scannedSessions: 5, silentSuccessSessions: 1, openTotal: 1, openCritical: 1, openWarn: 0, incidents: [] }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents/fp_exa/ack') && init?.method === 'POST') {
        return new Response(JSON.stringify({ incident: { fingerprint: 'fp_exa', status: 'acknowledged' } }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents/fp_exa')) {
        return new Response(JSON.stringify({
          incident: { fingerprint: 'fp_exa' },
          occurrences: [{ fingerprint: 'fp_exa', sessionKey: 'research:1', tool: 'web_search', excerpt: '402 Payment Required', outcome: 'succeeded', seenAt: 1000 }],
        }), { status: 200 });
      }
      if (url.includes('apps/doctor/incidents')) {
        return new Response(JSON.stringify({
          incidents: [{
            fingerprint: 'fp_exa', category: 'quota', severity: 'critical', tool: 'web_search',
            title: 'web_search: Quota exhausted', sampleExcerpt: '402 Payment Required',
            firstSeen: 1000, lastSeen: 2000, count: 2, sessionCount: 2, silentSuccessCount: 1,
            status: 'open', ackNote: null, ackedAt: null,
          }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    render(<DoctorPage />);
    await waitFor(() => expect(screen.getByText('web_search: Quota exhausted')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Evidence' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'research:1' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Ack' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('apps/doctor/incidents/fp_exa/ack'), expect.objectContaining({ method: 'POST' })));
  });
});
