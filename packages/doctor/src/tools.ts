import type { Extension } from '@earendil-works/pi-durable';
import { int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appMcpExtension, artifactsExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';
import { doctorReportKind } from './report.ts';
import type { DoctorIncident, DoctorOccurrence, DoctorProbeResult, IncidentStatus } from './types.ts';

const READ_ONLY = { readOnlyHint: true } as const;
const ACK_STATUSES = ['acknowledged', 'resolved', 'open'] as const;
const ACK_STATUS_SET = new Set<string>(ACK_STATUSES);

export type DoctorToolDeps = {
  summary: (windowHours?: number) => {
    scannedSessions: number;
    silentSuccessSessions: number;
    openTotal: number;
    openCritical: number;
    openWarn: number;
    openOperator: number;
    openInternal: number;
    incidents: DoctorIncident[];
  };
  evidence: (opts: { fingerprint?: string; sessionKey?: string; limit?: number }) => {
    incident?: DoctorIncident;
    occurrences: DoctorOccurrence[];
  };
  probe: () => Promise<DoctorProbeResult[]>;
  scan: (limit?: number) => Promise<{ scanned: number; errors: number }>;
  ack: (fingerprint: string, status: IncidentStatus, note?: string) => boolean;
};

const SUMMARY_SCHEMA = obj({
  window_hours: opt(int({ minimum: 1, maximum: 720, description: 'Lookback window in hours (default 168)' })),
}, { open: true }) as unknown as Record<string, unknown>;

const EVIDENCE_SCHEMA = obj({
  fingerprint: opt(str({ description: 'Incident fingerprint to inspect' })),
  session_key: opt(str({ description: 'Session key whose recorded error occurrences to inspect' })),
  limit: opt(int({ minimum: 1, maximum: 50, description: 'Max occurrence rows (default 15)' })),
}, { open: true }) as unknown as Record<string, unknown>;

const PROBE_SCHEMA = obj({}, { open: true }) as unknown as Record<string, unknown>;

const SCAN_SCHEMA = obj({
  limit: opt(int({ minimum: 1, maximum: 100, description: 'Max recent sessions to scan (default 50)' })),
}, { open: true }) as unknown as Record<string, unknown>;

const ACK_SCHEMA = obj({
  fingerprint: str({ minLength: 1, description: 'Incident fingerprint to update' }),
  status: oneOf(ACK_STATUSES),
  note: opt(str({ description: 'Optional operator note explaining resolution or triage' })),
}, { open: true }) as unknown as Record<string, unknown>;

/** Pre-declared MCP tool descriptors shared between the session client and `/apps/doctor/mcp`. */
export const DOCTOR_TOOL_INFOS: readonly McpToolInfo[] = [
  { name: 'doctor_summary', description: 'List open fingerprinted session tool/connection incidents, counts, and silent-success stats.', inputSchema: SUMMARY_SCHEMA, annotations: READ_ONLY },
  { name: 'doctor_evidence', description: 'Return verbatim error excerpts and affected session keys for an incident fingerprint or session.', inputSchema: EVIDENCE_SCHEMA, annotations: READ_ONLY },
  { name: 'doctor_probe', description: 'Run live read-only connection health probes against configured model providers and integrations.', inputSchema: PROBE_SCHEMA, annotations: READ_ONLY },
  { name: 'doctor_scan', description: 'Scan recent completed sessions into the doctor incident database before producing a report.', inputSchema: SCAN_SCHEMA },
  { name: 'doctor_ack', description: 'Mark an incident fingerprint acknowledged, resolved, or reopened with an optional note.', inputSchema: ACK_SCHEMA },
];

const iso = (ms: number) => new Date(ms).toISOString();

function formatSummary(s: ReturnType<DoctorToolDeps['summary']>): string {
  const head = `Doctor summary: scanned=${s.scannedSessions} sessions (silentSuccess=${s.silentSuccessSessions}), open=${s.openTotal} (critical=${s.openCritical}, warn=${s.openWarn}, operator=${s.openOperator}, internal=${s.openInternal})`;
  if (!s.incidents.length) return `${head}\nNo open incidents.`;
  const lines = s.incidents.map((i) =>
    `- [${i.severity}] ${i.fingerprint} (${i.category}) ${i.title} | count=${i.count} sessions=${i.sessionCount} silent=${i.silentSuccessCount} last=${iso(i.lastSeen)}\n  sample: ${i.sampleExcerpt}`,
  );
  return `${head}\n${lines.join('\n')}`;
}

function formatEvidence(data: ReturnType<DoctorToolDeps['evidence']>): string {
  const parts: string[] = [];
  if (data.incident) {
    const i = data.incident;
    parts.push(`Incident ${i.fingerprint} [${i.severity}/${i.status}] (${i.category}) ${i.title} — count=${i.count} sessions=${i.sessionCount} first=${iso(i.firstSeen)} last=${iso(i.lastSeen)}`);
  }
  if (!data.occurrences.length) return parts.length ? `${parts[0]}\nNo occurrences found.` : 'No error occurrences matched.';
  parts.push(...data.occurrences.map((o) => `- session=${o.sessionKey} outcome=${o.outcome} tool=${o.tool} at=${iso(o.seenAt)}\n  excerpt: ${o.excerpt}`));
  return parts.join('\n');
}

function formatProbes(results: DoctorProbeResult[]): string {
  if (!results.length) return 'No probes configured.';
  return results.map((r) => `- [${r.status}] ${r.name}${r.latencyMs !== undefined ? ` (${r.latencyMs}ms)` : ''}: ${r.detail}`).join('\n');
}

/** Builds executable MCP tool definitions for `/apps/doctor/mcp`. */
export function doctorMcpTools(deps: DoctorToolDeps): McpToolDef[] {
  return [
    {
      ...DOCTOR_TOOL_INFOS[0]!,
      execute: async (args) => ({ text: formatSummary(deps.summary(typeof args.window_hours === 'number' ? args.window_hours : undefined)) }),
    },
    {
      ...DOCTOR_TOOL_INFOS[1]!,
      execute: async (args) => {
        const fp = typeof args.fingerprint === 'string' ? args.fingerprint : undefined;
        const sk = typeof args.session_key === 'string' ? args.session_key : undefined;
        if (!fp && !sk) return { text: 'Provide fingerprint or session_key.', isError: true };
        const limit = typeof args.limit === 'number' ? args.limit : 15;
        return { text: formatEvidence(deps.evidence({ fingerprint: fp, sessionKey: sk, limit })) };
      },
    },
    {
      ...DOCTOR_TOOL_INFOS[2]!,
      execute: async () => ({ text: formatProbes(await deps.probe()) }),
    },
    {
      ...DOCTOR_TOOL_INFOS[3]!,
      execute: async (args) => {
        const res = await deps.scan(typeof args.limit === 'number' ? args.limit : 50);
        return { text: `Scanned ${res.scanned} recent sessions (${res.errors} export errors).` };
      },
    },
    {
      ...DOCTOR_TOOL_INFOS[4]!,
      execute: async (args) => {
        const fp = typeof args.fingerprint === 'string' ? args.fingerprint : '';
        const rawStatus = typeof args.status === 'string' ? args.status : 'acknowledged';
        if (!ACK_STATUS_SET.has(rawStatus)) return { text: 'status must be open, acknowledged, or resolved', isError: true };
        const status = rawStatus as IncidentStatus;
        const note = typeof args.note === 'string' ? args.note : undefined;
        const ok = deps.ack(fp, status, note);
        return ok ? { text: `Updated ${fp} to ${status}.` } : { text: `Incident not found: ${fp}`, isError: true };
      },
    },
  ];
}

/** Session-process extensions for the doctor plugin: deferred MCP tools + `doctor.report` artifact support. */
export function doctorSessionExtensions(opts: { deferred?: boolean } = {}): Extension[] {
  const deferred = opts.deferred ?? true;
  return [
    ...appMcpExtension('doctor', DOCTOR_TOOL_INFOS, { deferred }),
    artifactsExtension([doctorReportKind], { deferred }),
  ];
}
