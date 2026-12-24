import type { Extension } from '@earendil-works/pi-durable';
import { int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appMcpExtension, artifactsExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';
import { doctorReportKind } from './report.ts';
import type { DiagnosisOutcome, HealthSnapshot, RetestResult, Signal, SignalList, SignalSeverity, SignalState } from './types.ts';

const READ_ONLY = { readOnlyHint: true } as const;
const SIGNAL_STATES = ['active', 'dismissed', 'resolved', 'all'] as const;
const SIGNAL_SEVERITIES = ['critical', 'warning'] as const;
const DIAGNOSIS_OUTCOMES = ['still_failing', 'cleared', 'inconclusive'] as const;
const SUBJECT_TYPES = ['check', 'signal'] as const;

export type DoctorToolDeps = {
  getStatus: () => HealthSnapshot | undefined;
  runChecks: (checkId?: string) => Promise<HealthSnapshot | RetestResult | { error: string } | undefined>;
  listSignals: (opts: { state?: SignalState | 'all'; severity?: SignalSeverity; kind?: string; limit?: number }) => SignalList;
  dismissSignal: (signalId: string, note?: string) => { ok: boolean; detail: string };
  recordDiagnosis: (input: {
    checkupId?: string;
    subjectType: 'check' | 'signal';
    subjectId: string;
    outcome: DiagnosisOutcome;
    summary: string;
    recommendation: string;
  }) => { ok: boolean; detail: string };
};

const EMPTY_SCHEMA = obj({}, { open: true }) as unknown as Record<string, unknown>;

const RUN_CHECKS_SCHEMA = obj({
  check_id: opt(str({ description: 'Optional stable check id to retest (omit to run all checks)' })),
}, { open: true }) as unknown as Record<string, unknown>;

const SIGNALS_SCHEMA = obj({
  state: opt(oneOf(SIGNAL_STATES)),
  severity: opt(oneOf(SIGNAL_SEVERITIES)),
  kind: opt(str({ description: 'Optional structured signal kind filter' })),
  limit: opt(int({ minimum: 1, maximum: 100, description: 'Max signals to return (default 25)' })),
}, { open: true }) as unknown as Record<string, unknown>;

const DISMISS_SCHEMA = obj({
  signal_id: str({ minLength: 1, description: 'Opaque signal id to dismiss' }),
  note: opt(str({ description: 'Optional operator note recorded with the dismissal' })),
}, { open: true }) as unknown as Record<string, unknown>;

const DIAGNOSIS_SCHEMA = obj({
  checkup_id: opt(str({ description: 'Active checkup id, if part of a checkup' })),
  subject_type: oneOf(SUBJECT_TYPES),
  subject_id: str({ minLength: 1, description: 'Check id (e.g. integrations.github) or signal id' }),
  outcome: oneOf(DIAGNOSIS_OUTCOMES),
  summary: str({ minLength: 1, description: '1-2 plain-English sentences explaining what was found' }),
  recommendation: str({ minLength: 1, description: 'Concrete next step for the operator' }),
}, { open: true }) as unknown as Record<string, unknown>;

/** Pre-declared MCP tool descriptors shared between the session client and `/apps/doctor/mcp`. */
export const DOCTOR_TOOL_INFOS: readonly McpToolInfo[] = [
  { name: 'doctor_status', description: 'Return the latest canonical Doctor v2 health snapshot (overall status, counts, checks, and active signals).', inputSchema: EMPTY_SCHEMA, annotations: READ_ONLY },
  { name: 'doctor_run_checks', description: 'Run all deterministic Doctor live checks or retest a single check by id.', inputSchema: RUN_CHECKS_SCHEMA },
  { name: 'doctor_signals', description: 'List structured runtime reliability signals filtered by state, severity, or kind.', inputSchema: SIGNALS_SCHEMA, annotations: READ_ONLY },
  { name: 'doctor_dismiss_signal', description: 'Dismiss an active structured runtime signal with an optional note.', inputSchema: DISMISS_SCHEMA },
  { name: 'doctor_record_diagnosis', description: 'Attach a structured checkup diagnosis to a failing/warning check or active signal.', inputSchema: DIAGNOSIS_SCHEMA },
];

function formatSnapshot(snap: HealthSnapshot): string {
  const c = snap.counts;
  const head = `Doctor status: ${snap.overallStatus} (${c.failing} failing, ${c.warning} warning, ${c.activeSignals} active signals, ${c.passing} passing, ${c.skipped} skipped; checked ${snap.checkedAt})`;
  const issues = snap.checks.filter((ch) => ch.status === 'failing' || ch.status === 'warning');
  const lines: string[] = [head];
  for (const ch of issues) {
    const ev = ch.evidence?.map((e) => `${e.label}=${e.value}`).join(', ');
    lines.push(`- [check:${ch.status}] ${ch.id} (${ch.name}): ${ch.title}${ev ? ` [${ev}]` : ''}`);
  }
  for (const sig of snap.activeSignals) {
    lines.push(`- [signal:${sig.severity}] ${sig.id} (${sig.kind}): ${sig.title} (seen ${sig.occurrenceCount}x, last ${sig.lastSeenAt})`);
  }
  if (issues.length === 0 && snap.activeSignals.length === 0) lines.push('All checks passing and no active signals.');
  return lines.join('\n');
}

function formatSignals(list: SignalList): string {
  if (list.items.length === 0) return 'No matching runtime signals.';
  return list.items.map((s: Signal) =>
    `- [${s.state}/${s.severity}] ${s.id} (${s.kind}) ${s.title} | seen=${s.occurrenceCount}x last=${s.lastSeenAt}`,
  ).join('\n');
}

/** Builds executable MCP tool definitions for `/apps/doctor/mcp`. */
export function doctorMcpTools(deps: DoctorToolDeps): McpToolDef[] {
  return [
    {
      ...DOCTOR_TOOL_INFOS[0]!,
      execute: async () => {
        const snap = deps.getStatus();
        return snap ? { text: formatSnapshot(snap) } : { text: 'No completed health snapshot yet; run doctor_run_checks first.' };
      },
    },
    {
      ...DOCTOR_TOOL_INFOS[1]!,
      execute: async (args) => {
        const checkId = typeof args.check_id === 'string' && args.check_id.trim() ? args.check_id.trim() : undefined;
        const result = await deps.runChecks(checkId);
        if (!result) return { text: `Unknown check id: ${checkId}`, isError: true };
        if ('error' in result) return { text: result.error, isError: true };
        if ('check' in result) {
          const ch = result.check;
          return { text: `Retested ${ch.id}: [${ch.status}] ${ch.title} (overall: ${result.overallStatus})` };
        }
        return { text: formatSnapshot(result) };
      },
    },
    {
      ...DOCTOR_TOOL_INFOS[2]!,
      execute: async (args) => {
        const state = typeof args.state === 'string' ? (args.state as SignalState | 'all') : 'all';
        const severity = typeof args.severity === 'string' ? (args.severity as SignalSeverity) : undefined;
        const kind = typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : undefined;
        const limit = typeof args.limit === 'number' ? args.limit : 25;
        return { text: formatSignals(deps.listSignals({ state, severity, kind, limit })) };
      },
    },
    {
      ...DOCTOR_TOOL_INFOS[3]!,
      execute: async (args) => {
        const id = typeof args.signal_id === 'string' ? args.signal_id.trim() : '';
        if (!id) return { text: 'signal_id is required', isError: true };
        const note = typeof args.note === 'string' ? args.note.trim() || undefined : undefined;
        const res = deps.dismissSignal(id, note);
        return res.ok ? { text: res.detail } : { text: res.detail, isError: true };
      },
    },
    {
      ...DOCTOR_TOOL_INFOS[4]!,
      execute: async (args) => {
        const subjectType = args.subject_type === 'check' || args.subject_type === 'signal' ? args.subject_type : undefined;
        const subjectId = typeof args.subject_id === 'string' ? args.subject_id.trim() : '';
        const outcome = DIAGNOSIS_OUTCOMES.includes(args.outcome as DiagnosisOutcome) ? (args.outcome as DiagnosisOutcome) : undefined;
        const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
        const recommendation = typeof args.recommendation === 'string' ? args.recommendation.trim() : '';
        if (!subjectType || !subjectId || !outcome || !summary || !recommendation) {
          return { text: 'subject_type, subject_id, outcome, summary, and recommendation are required', isError: true };
        }
        const checkupId = typeof args.checkup_id === 'string' && args.checkup_id.trim() ? args.checkup_id.trim() : undefined;
        const res = deps.recordDiagnosis({ checkupId, subjectType, subjectId, outcome, summary, recommendation });
        return res.ok ? { text: res.detail } : { text: res.detail, isError: true };
      },
    },
  ];
}

/** Session-process extensions for Doctor v2: deferred MCP tools + `doctor.report` artifact support. */
export function doctorSessionExtensions(opts: { deferred?: boolean } = {}): Extension[] {
  const deferred = opts.deferred ?? true;
  return [
    ...appMcpExtension('doctor', DOCTOR_TOOL_INFOS, { deferred }),
    artifactsExtension([doctorReportKind], { deferred }),
  ];
}
