import type { ArtifactKind } from '@quack/sdk';
import type { DoctorReport } from './types.ts';

export const DOCTOR_REPORT_KIND = 'doctor.report';
export const DOCTOR_REPORT_PATH = 'artifacts/doctor-report.json';

const STATUSES = ['healthy', 'degraded', 'unhealthy'] as const;
const SEVERITIES = new Set(['critical', 'warn', 'info']);
const CATEGORIES = new Set(['auth', 'quota', 'connection', 'sandbox_env', 'tool_error', 'model_fault', 'judge_outage', 'loop_guard']);

const DOCTOR_REPORT_SCHEMA_DOC = [
  'JSON object with required top-level fields:',
  '- generatedAt: ISO-8601 timestamp string',
  '- windowHours: positive number (lookback window scanned)',
  '- status: "healthy" | "degraded" | "unhealthy"',
  '- summary: concise 1-2 sentence executive summary',
  '- probes: array of { name, status ("ok"|"warn"|"error"|"na"), latencyMs?, detail }',
  '- findings: array of { fingerprint, severity ("critical"|"warn"|"info"), category ("auth"|"quota"|"connection"|"sandbox_env"|"tool_error"|"model_fault"|"judge_outage"|"loop_guard"), title, diagnosis, impact: { occurrences, sessions, silentSuccesses, firstSeen, lastSeen }, evidence: [{ sessionKey, tool?, excerpt, at? }], remediation: { summary, command?, url? } }',
  'Every finding MUST cite at least one concrete evidence item with a real sessionKey and verbatim excerpt from doctor_evidence.',
].join('\n');

function parseReport(text: string): DoctorReport | undefined {
  try {
    const parsed = JSON.parse(text) as DoctorReport;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function validateFinding(f: DoctorReport['findings'][number], i: number): string[] {
  const issues: string[] = [];
  if (!f.fingerprint?.trim()) issues.push(`findings[${i}].fingerprint must be non-empty`);
  if (!SEVERITIES.has(f.severity)) issues.push(`findings[${i}].severity must be critical, warn, or info`);
  if (!CATEGORIES.has(f.category)) issues.push(`findings[${i}].category is invalid`);
  if (!f.title?.trim()) issues.push(`findings[${i}].title must be non-empty`);
  if (!f.diagnosis?.trim()) issues.push(`findings[${i}].diagnosis must be non-empty`);
  if (!Array.isArray(f.evidence) || f.evidence.length === 0) issues.push(`findings[${i}] must cite at least one evidence entry with sessionKey and excerpt`);
  else if (f.evidence.some((e) => !e.sessionKey?.trim() || !e.excerpt?.trim())) issues.push(`findings[${i}].evidence entries require sessionKey and excerpt`);
  if (!f.remediation?.summary?.trim()) issues.push(`findings[${i}].remediation.summary must be non-empty`);
  return issues;
}

function validateReport(text: string): string[] {
  const r = parseReport(text);
  if (!r) return ['doctor.report must be valid JSON'];
  const issues: string[] = [];
  if (!STATUSES.includes(r.status)) issues.push('status must be healthy, degraded, or unhealthy');
  if (!r.summary?.trim()) issues.push('summary must be non-empty');
  if (!Array.isArray(r.probes)) issues.push('probes must be an array');
  if (!Array.isArray(r.findings)) issues.push('findings must be an array');
  else r.findings.forEach((f, i) => issues.push(...validateFinding(f, i)));
  return issues;
}

/** Structured diagnostic healthcheck report artifact backed by concrete session evidence. */
export const doctorReportKind: ArtifactKind = {
  kind: DOCTOR_REPORT_KIND,
  path: DOCTOR_REPORT_PATH,
  description: 'Structured Quack doctor healthcheck report: live connection probes plus fingerprinted tool/connection error findings with session evidence and remediation.',
  schema: DOCTOR_REPORT_SCHEMA_DOC,
  validate: validateReport,
  outcome: (text) => parseReport(text)?.status,
  summarize: (text) => {
    const r = parseReport(text);
    if (!r) return 'Doctor report';
    const crit = r.findings.filter((f) => f.severity === 'critical').length;
    const warn = r.findings.filter((f) => f.severity === 'warn').length;
    const label = r.status.charAt(0).toUpperCase() + r.status.slice(1);
    return `${label}: ${crit} critical, ${warn} warn — ${r.summary}`.slice(0, 180);
  },
};
