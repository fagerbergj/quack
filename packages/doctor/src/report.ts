import type { ArtifactKind } from '@quack/sdk';
import { isPlainObject, type DoctorReport } from './types.ts';

export const DOCTOR_REPORT_KIND = 'doctor.report';
export const DOCTOR_REPORT_PATH = 'artifacts/doctor-report.json';

const OVERALL_STATUSES = new Set(['healthy', 'degraded', 'unhealthy']);
const OUTCOMES = new Set(['still_failing', 'cleared', 'inconclusive']);
const SUBJECT_TYPES = new Set(['check', 'signal']);

const DOCTOR_REPORT_SCHEMA_DOC = [
  'JSON object with required top-level fields:',
  '- generatedAt: ISO-8601 timestamp string',
  '- overallStatus: "healthy" | "degraded" | "unhealthy"',
  '- summary: concise 1-2 sentence executive summary',
  '- counts: { checksTotal, passing, warning, failing, skipped, activeSignals, criticalSignals, warningSignals }',
  '- results: array of { subjectType ("check"|"signal"), subjectId, name, outcome ("still_failing"|"cleared"|"inconclusive"), summary, recommendation }',
].join('\n');

const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function parseReport(text: string): DoctorReport | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? (parsed as DoctorReport) : undefined;
  } catch {
    return undefined;
  }
}

function validateCounts(counts: unknown): string[] {
  if (!isPlainObject(counts)) return ['counts must be an object'];
  const keys = ['checksTotal', 'passing', 'warning', 'failing', 'skipped', 'activeSignals', 'criticalSignals', 'warningSignals'];
  return keys.filter((k) => !nonNegInt(counts[k])).map((k) => `counts.${k} must be a non-negative integer`);
}

function validateResultItem(item: unknown, i: number): string[] {
  if (!isPlainObject(item)) return [`results[${i}] must be an object`];
  const issues: string[] = [];
  if (!nonEmptyStr(item.subjectType) || !SUBJECT_TYPES.has(item.subjectType)) issues.push(`results[${i}].subjectType must be check or signal`);
  if (!nonEmptyStr(item.subjectId)) issues.push(`results[${i}].subjectId must be non-empty`);
  if (!nonEmptyStr(item.name)) issues.push(`results[${i}].name must be non-empty`);
  if (!nonEmptyStr(item.outcome) || !OUTCOMES.has(item.outcome)) issues.push(`results[${i}].outcome must be still_failing, cleared, or inconclusive`);
  if (!nonEmptyStr(item.summary)) issues.push(`results[${i}].summary must be non-empty`);
  if (!nonEmptyStr(item.recommendation)) issues.push(`results[${i}].recommendation must be non-empty`);
  return issues;
}

function validateReport(text: string): string[] {
  const r = parseReport(text);
  if (!r) return ['doctor.report must be valid JSON'];
  const issues: string[] = [];
  if (!nonEmptyStr(r.generatedAt)) issues.push('generatedAt must be non-empty');
  if (!nonEmptyStr(r.overallStatus) || !OVERALL_STATUSES.has(r.overallStatus)) issues.push('overallStatus must be healthy, degraded, or unhealthy');
  if (!nonEmptyStr(r.summary)) issues.push('summary must be non-empty');
  issues.push(...validateCounts(r.counts));
  if (!Array.isArray(r.results)) issues.push('results must be an array');
  else r.results.forEach((item, i) => issues.push(...validateResultItem(item, i)));
  return issues;
}

/** Structured Doctor v2 checkup report artifact summarizing live checks and checkup diagnoses. */
export const doctorReportKind: ArtifactKind = {
  kind: DOCTOR_REPORT_KIND,
  path: DOCTOR_REPORT_PATH,
  description: 'Structured Quack Doctor v2 checkup report summarizing live health counts and per-issue diagnoses.',
  schema: DOCTOR_REPORT_SCHEMA_DOC,
  validate: validateReport,
  outcome: (text) => parseReport(text)?.overallStatus,
  summarize: (text) => {
    const r = parseReport(text);
    if (!r) return 'Doctor checkup report';
    const label = r.overallStatus.charAt(0).toUpperCase() + r.overallStatus.slice(1);
    return `${label}: ${r.summary}`.slice(0, 180);
  },
};
