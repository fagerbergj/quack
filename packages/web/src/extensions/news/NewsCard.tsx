import type { SealedArtifact } from '../../api.ts';
import { Badge, Card } from '../../ui/index.ts';
import type { NewsReportArtifactData } from './api.ts';

/** Compact artifact card rendering a sealed `news.report` digest inside sessions and artifact lists. */
export function NewsCard({ a, report }: { a: SealedArtifact; report: NewsReportArtifactData }) {
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[14.5px] font-semibold text-ink">{report.title}</span>
          <Badge tone="neutral" className="tabular-nums">v{report.version || a.version}</Badge>
        </div>
        <span
          className="text-xs tabular-nums text-muted"
          title={`${report.filteredCount} filtered, ${report.sourcesChecked} sources checked`}
        >
          {report.keptCount} kept
        </span>
      </div>
      <p className="m-0 text-[13.5px] leading-relaxed text-ink-2">{report.summary}</p>
      {report.items.length > 0 && (
        <ul className="m-0 flex list-none flex-col divide-y divide-line border-t border-line p-0">
          {report.items.slice(0, 6).map((item) => (
            <li key={item.id} className="py-2 text-xs last:pb-0">
              <a href={item.url} target="_blank" rel="noreferrer" className="focus-ring rounded-sm font-medium text-ink hover:text-link hover:underline">
                {item.title}
              </a>
              {item.whyItMatters && <p className="mt-0.5 mb-0 text-ink-2">{item.whyItMatters}</p>}
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end">
        <a href="#/news" className="focus-ring rounded-sm text-xs font-medium text-link hover:underline">Open in News Report →</a>
      </div>
    </Card>
  );
}
