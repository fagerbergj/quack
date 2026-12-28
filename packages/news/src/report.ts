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

const REPORT_SCHEMA = `JSON object returned by news_publish_report.artifact:
{
  "reportId": "rep_abc123",
  "version": 1,
  "runId": "run_abc123",
  "title": "News Report — Dec 28, 2026",
  "summary": "1-2 sentence plain-English overview of the highest-signal items.",
  "highlights": ["Crisp takeaway bullet (0-5 items)"],
  "generatedAt": "2026-12-28T13:00:00.000Z",
  "keptCount": 3,
  "filteredCount": 12,
  "sourcesChecked": 6,
  "items": [
    {
      "id": "itm_abc123",
      "title": "Concrete release or story headline",
      "url": "https://example.com/release",
      "categoryId": "local-ai",
      "whyItMatters": "What changed and why it matters for your setup.",
      "sourceName": "Project Releases",
      "mergedCount": 1
    }
  ]
}
Pass news_publish_report's returned artifact payload directly to deliver_artifact(type: "news.report", content: artifact). Skip sealing on quiet runs.`;

/** Immutable versioned News Report digest artifact. */
export const newsReportKind: ArtifactKind = {
  kind: NEWS_REPORT_KIND,
  path: NEWS_REPORT_PATH,
  description: 'Immutable versioned News Report digest summarizing curated items across configured sources and web discovery.',
  schema: REPORT_SCHEMA,
  serialize: (input) => (typeof input === 'string' ? input : JSON.stringify(input, null, 2)),
  validate: validateNewsReport,
  summarize: (text) => {
    const r = parseNewsReport(text);
    if (!r) return 'News Report';
    return `v${r.version} (${r.keptCount} kept) — ${r.summary}`.slice(0, 180);
  },
};
