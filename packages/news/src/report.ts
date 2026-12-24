import type { ArtifactKind } from '@quack/sdk';
import type { NewsReportArtifact } from './types.ts';

export const NEWS_REPORT_KIND = 'news.report';
export const NEWS_REPORT_PATH = 'artifacts/news-report.json';

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function parseNewsReport(text: string): NewsReportArtifact | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRec(parsed) ? (parsed as NewsReportArtifact) : undefined;
  } catch {
    return undefined;
  }
}

function validateNewsReport(text: string): string[] {
  const r = parseNewsReport(text);
  if (!r) return ['news.report must be valid JSON'];
  const issues: string[] = [];
  if (!nonEmpty(r.reportId)) issues.push('reportId must be non-empty');
  if (typeof r.version !== 'number' || r.version < 1) issues.push('version must be >= 1');
  if (!nonEmpty(r.title)) issues.push('title must be non-empty');
  if (!nonEmpty(r.summary)) issues.push('summary must be non-empty');
  if (!Array.isArray(r.items)) issues.push('items must be an array');
  return issues;
}

/** Immutable versioned News Report digest artifact. */
export const newsReportKind: ArtifactKind = {
  kind: NEWS_REPORT_KIND,
  path: NEWS_REPORT_PATH,
  description: 'Immutable versioned News Report digest summarizing curated items across configured sources.',
  schema: 'JSON object with reportId, version, runId, title, summary, highlights[], generatedAt, keptCount, filteredCount, sourcesChecked, items[].',
  validate: validateNewsReport,
  summarize: (text) => {
    const r = parseNewsReport(text);
    if (!r) return 'News Report';
    return `v${r.version} (${r.keptCount} kept) — ${r.summary}`.slice(0, 180);
  },
};
