import type { ArtifactKind } from '@quack/sdk';
import type { PlaytestBugSeverity, PlaytestDefectCategory, PlaytestReport, PlaytestVerdict } from './types.ts';

export const PLAYTEST_REPORT_KIND = 'playtest.report';
export const PLAYTEST_REPORT_PATH = 'artifacts/playtest-report.json';

const VERDICTS = new Set<PlaytestVerdict>(['pass', 'issues_found', 'broken']);
const SEVERITIES = new Set<PlaytestBugSeverity>(['critical', 'major', 'minor', 'cosmetic']);
const DEFECT_CATEGORIES = new Set<PlaytestDefectCategory>([
  'grounding_miss',
  'input_defect',
  'state_defect',
  'console_network_defect',
  'visual_defect',
]);

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** Parses serialized `playtest.report` JSON, returning undefined when malformed. */
export function parsePlaytestReport(text: string): PlaytestReport | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRec(parsed) ? (parsed as PlaytestReport) : undefined;
  } catch {
    return undefined;
  }
}

function validateCheck(item: unknown, idx: number, issues: string[]): void {
  const prefix = `checks[${idx}]`;
  if (!isRec(item)) { issues.push(`${prefix} must be an object`); return; }
  if (!nonEmpty(item.name)) issues.push(`${prefix}.name must be a non-empty string`);
  if (typeof item.passed !== 'boolean') issues.push(`${prefix}.passed must be a boolean`);
  if (item.notes !== undefined && typeof item.notes !== 'string') issues.push(`${prefix}.notes must be a string`);
}

function validateBug(item: unknown, idx: number, issues: string[]): void {
  const prefix = `bugs[${idx}]`;
  if (!isRec(item)) { issues.push(`${prefix} must be an object`); return; }
  if (typeof item.severity !== 'string' || !SEVERITIES.has(item.severity as PlaytestBugSeverity)) {
    issues.push(`${prefix}.severity must be critical, major, minor, or cosmetic`);
  }
  if (item.category !== undefined && (typeof item.category !== 'string' || !DEFECT_CATEGORIES.has(item.category as PlaytestDefectCategory))) {
    issues.push(`${prefix}.category must be grounding_miss, input_defect, state_defect, console_network_defect, or visual_defect`);
  }
  if (!nonEmpty(item.title)) issues.push(`${prefix}.title must be a non-empty string`);
  if (!nonEmpty(item.repro)) issues.push(`${prefix}.repro must be a non-empty string`);
  if (!nonEmpty(item.expected)) issues.push(`${prefix}.expected must be a non-empty string`);
  if (!nonEmpty(item.actual)) issues.push(`${prefix}.actual must be a non-empty string`);
}

function validatePlaytestReport(text: string): string[] {
  const report = parsePlaytestReport(text);
  if (!report) return ['playtest.report must be valid JSON'];
  const issues: string[] = [];
  if (!nonEmpty(report.game)) issues.push('game must be a non-empty string');
  if (!nonEmpty(report.url)) issues.push('url must be a non-empty string');
  if (typeof report.verdict !== 'string' || !VERDICTS.has(report.verdict as PlaytestVerdict)) {
    issues.push('verdict must be pass, issues_found, or broken');
  }
  if (!Array.isArray(report.viewportsTested) || report.viewportsTested.length === 0 || report.viewportsTested.some((v) => !nonEmpty(v))) {
    issues.push('viewportsTested must be a non-empty array of strings');
  }
  if (!nonEmpty(report.summary)) issues.push('summary must be a non-empty string');
  if (!Array.isArray(report.checks)) issues.push('checks must be an array');
  else report.checks.forEach((c, idx) => validateCheck(c, idx, issues));
  if (!Array.isArray(report.bugs)) issues.push('bugs must be an array');
  else report.bugs.forEach((b, idx) => validateBug(b, idx, issues));
  if (!nonNegInt(report.consoleErrorCount)) issues.push('consoleErrorCount must be a non-negative integer');
  if (!nonNegInt(report.networkErrorCount)) issues.push('networkErrorCount must be a non-negative integer');
  return issues;
}

const PLAYTEST_REPORT_SCHEMA = `JSON object:
{
  "game": "Quackstorm",
  "url": "http://games:3000/games/quackstorm",
  "verdict": "pass" | "issues_found" | "broken",
  "viewportsTested": ["desktop (1280x720)", "mobile (390x844)"],
  "summary": "1-3 sentence plain-English summary of playtest findings.",
  "checks": [
    { "name": "Initial load & title screen", "passed": true, "notes": "Rendered cleanly with zero console errors." }
  ],
  "bugs": [
    {
      "severity": "critical" | "major" | "minor" | "cosmetic",
      "category": "grounding_miss" | "input_defect" | "state_defect" | "console_network_defect" | "visual_defect",
      "title": "Short bug title",
      "repro": "Step-by-step reproduction actions",
      "expected": "Expected behavior",
      "actual": "Observed behavior"
    }
  ],
  "consoleErrorCount": 0,
  "networkErrorCount": 0
}`;

const VERDICT_LABELS: Record<PlaytestVerdict, string> = {
  pass: 'Pass',
  issues_found: 'Issues found',
  broken: 'Broken',
};

/** Sealed artifact summarizing an automated game playtest run. */
export const playtestReportKind: ArtifactKind = {
  kind: PLAYTEST_REPORT_KIND,
  path: PLAYTEST_REPORT_PATH,
  description: 'Structured game playtest report with verdict, viewports tested, checks, bugs, and runtime error counts.',
  schema: PLAYTEST_REPORT_SCHEMA,
  serialize: (input) => (typeof input === 'string' ? input : JSON.stringify(input, null, 2)),
  validate: validatePlaytestReport,
  summarize: (text) => {
    const r = parsePlaytestReport(text);
    if (!r) return 'Game Playtest Report';
    const label = VERDICT_LABELS[r.verdict] ?? r.verdict;
    return `${r.game}: ${label} — ${r.summary}`.slice(0, 180);
  },
};
