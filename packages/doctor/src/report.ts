import type { ArtifactKind } from '@quack/sdk';
import type { DoctorReport } from './types.ts';

export const DOCTOR_REPORT_KIND = 'doctor.report';
export const DOCTOR_REPORT_PATH = 'artifacts/doctor-report.json';

const STATUSES = ['healthy', 'degraded', 'unhealthy'] as const;
const SEVERITIES = new Set(['critical', 'warn', 'info']);
const CATEGORIES = new Set(['auth', 'quota', 'connection', 'sandbox_env', 'tool_error', 'model_fault', 'judge_outage', 'loop_guard']);
const PROBE_STATUSES = new Set(['ok', 'warn', 'error', 'na']);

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

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const nonNegNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function parseReport(text: string): DoctorReport | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRec(parsed) ? (parsed as DoctorReport) : undefined;
  } catch {
    return undefined;
  }
}

function validateProbe(p: unknown, i: number): string[] {
  if (!isRec(p)) return [`probes[${i}] must be an object`];
  const issues: string[] = [];
  if (!nonEmptyStr(p.name)) issues.push(`probes[${i}].name must be non-empty`);
  if (!nonEmptyStr(p.status) || !PROBE_STATUSES.has(p.status)) issues.push(`probes[${i}].status must be ok, warn, error, or na`);
  if (!nonEmptyStr(p.detail)) issues.push(`probes[${i}].detail must be non-empty`);
  return issues;
}

function validateImpact(impact: unknown, i: number): string[] {
  if (!isRec(impact)) return [`findings[${i}].impact must be an object`];
  const issues: string[] = [];
  if (!nonNegNum(impact.occurrences) || impact.occurrences < 1) issues.push(`findings[${i}].impact.occurrences must be >= 1`);
  if (!nonNegNum(impact.sessions) || impact.sessions < 1) issues.push(`findings[${i}].impact.sessions must be >= 1`);
  if (!nonNegNum(impact.silentSuccesses)) issues.push(`findings[${i}].impact.silentSuccesses must be >= 0`);
  if (!nonEmptyStr(impact.firstSeen)) issues.push(`findings[${i}].impact.firstSeen must be non-empty`);
  if (!nonEmptyStr(impact.lastSeen)) issues.push(`findings[${i}].impact.lastSeen must be non-empty`);
  return issues;
}

function validateEvidence(ev: unknown, i: number): string[] {
  if (!Array.isArray(ev) || ev.length === 0) return [`findings[${i}] must cite at least one evidence entry with sessionKey and excerpt`];
  const bad = ev.some((e) => !isRec(e) || !nonEmptyStr(e.sessionKey) || !nonEmptyStr(e.excerpt));
  return bad ? [`findings[${i}].evidence entries require sessionKey and excerpt`] : [];
}

function validateFinding(f: unknown, i: number): string[] {
  if (!isRec(f)) return [`findings[${i}] must be an object`];
  const issues: string[] = [];
  if (!nonEmptyStr(f.fingerprint)) issues.push(`findings[${i}].fingerprint must be non-empty`);
  if (!nonEmptyStr(f.severity) || !SEVERITIES.has(f.severity)) issues.push(`findings[${i}].severity must be critical, warn, or info`);
  if (!nonEmptyStr(f.category) || !CATEGORIES.has(f.category)) issues.push(`findings[${i}].category is invalid`);
  if (!nonEmptyStr(f.title)) issues.push(`findings[${i}].title must be non-empty`);
  if (!nonEmptyStr(f.diagnosis)) issues.push(`findings[${i}].diagnosis must be non-empty`);
  issues.push(...validateImpact(f.impact, i), ...validateEvidence(f.evidence, i));
  if (!isRec(f.remediation) || !nonEmptyStr(f.remediation.summary)) issues.push(`findings[${i}].remediation.summary must be non-empty`);
  return issues;
}

function validateReport(text: string): string[] {
  const r = parseReport(text);
  if (!r) return ['doctor.report must be valid JSON'];
  const issues: string[] = [];
  if (!nonEmptyStr(r.generatedAt)) issues.push('generatedAt must be non-empty');
  if (!nonNegNum(r.windowHours) || r.windowHours < 1) issues.push('windowHours must be a positive number');
  if (!STATUSES.includes(r.status)) issues.push('status must be healthy, degraded, or unhealthy');
  if (!nonEmptyStr(r.summary)) issues.push('summary must be non-empty');
  if (!Array.isArray(r.probes)) issues.push('probes must be an array');
  else r.probes.forEach((p, i) => issues.push(...validateProbe(p, i)));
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
