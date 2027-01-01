import type { SealedArtifact } from '../../api.ts';
import { plural } from '../../format.ts';
import { Badge, Card, StatusMark, type BadgeTone } from '../../ui/index.ts';
import type { PlaytestBug, PlaytestBugSeverity, PlaytestReport, PlaytestVerdict } from './api.ts';

const VERDICT_META: Record<PlaytestVerdict, { label: string; tone: BadgeTone }> = {
  pass: { label: 'Pass', tone: 'success' },
  issues_found: { label: 'Issues found', tone: 'warning' },
  broken: { label: 'Broken', tone: 'danger' },
};

const SEVERITY_TONE: Record<PlaytestBugSeverity, BadgeTone> = {
  critical: 'danger',
  major: 'danger',
  minor: 'warning',
  cosmetic: 'info',
};

const CATEGORY_LABELS: Record<string, string> = {
  grounding_miss: 'Grounding',
  input_defect: 'Input',
  state_defect: 'State',
  console_network_defect: 'Console / Network',
  visual_defect: 'Visual',
};

function BugItem({ bug }: { bug: PlaytestBug }) {
  const tone = SEVERITY_TONE[bug.severity] ?? 'neutral';
  const catLabel = bug.category ? (CATEGORY_LABELS[bug.category] ?? bug.category) : undefined;
  return (
    <li className="py-2.5 last:pb-0">
      <details className="group">
        <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-2 rounded text-[13.5px] font-medium text-ink">
          <span className="flex min-w-0 items-center gap-2">
            <Badge tone={tone} className="capitalize">{bug.severity}</Badge>
            {catLabel && <Badge tone="neutral">{catLabel}</Badge>}
            <span className="min-w-0 truncate">{bug.title}</span>
          </span>
          <span className="flex-none text-xs text-muted group-open:hidden">Details</span>
          <span className="hidden flex-none text-xs text-muted group-open:inline">Hide</span>
        </summary>
        <dl className="m-0 mt-2 flex flex-col gap-1.5 rounded-[12px] border border-line bg-soft/60 p-3 text-xs leading-relaxed">
          <div>
            <dt className="font-semibold text-muted uppercase">Repro</dt>
            <dd className="m-0 text-ink-2">{bug.repro}</dd>
          </div>
          <div>
            <dt className="font-semibold text-muted uppercase">Expected</dt>
            <dd className="m-0 text-ink-2">{bug.expected}</dd>
          </div>
          <div>
            <dt className="font-semibold text-muted uppercase">Actual</dt>
            <dd className="m-0 text-ink">{bug.actual}</dd>
          </div>
        </dl>
      </details>
    </li>
  );
}

/** Mallard Native artifact card rendering a sealed `playtest.report`. */
export function PlaytestReportCard({ report }: { a: SealedArtifact; report: PlaytestReport }) {
  const verdict = VERDICT_META[report.verdict] ?? { label: report.verdict, tone: 'neutral' as BadgeTone };
  const viewports = Array.isArray(report.viewportsTested) ? report.viewportsTested : [];
  const passedCount = report.checks.filter((c) => c.passed).length;
  const totalErrors = (report.consoleErrorCount ?? 0) + (report.networkErrorCount ?? 0);

  return (
    <Card className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Badge tone={verdict.tone}>{verdict.label}</Badge>
          <span className="truncate text-[15px] font-semibold text-ink">{report.game}</span>
        </div>
        <div className="flex flex-none flex-wrap items-center gap-1.5 text-xs tabular-nums">
          <Badge tone={report.consoleErrorCount > 0 ? 'danger' : 'neutral'}>
            {plural(report.consoleErrorCount ?? 0, 'console error')}
          </Badge>
          <Badge tone={report.networkErrorCount > 0 ? 'danger' : 'neutral'}>
            {plural(report.networkErrorCount ?? 0, 'network error')}
          </Badge>
        </div>
      </div>

      <p className="m-0 text-[13.5px] leading-relaxed text-ink-2">{report.summary}</p>

      {viewports.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {viewports.map((vp) => (
            <Badge key={vp} tone="neutral">{vp}</Badge>
          ))}
        </div>
      )}

      {report.checks.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="m-0 text-xs font-semibold tracking-wider text-muted uppercase">Checks</h3>
            <span className="text-xs tabular-nums text-muted">{`${passedCount}/${report.checks.length} passed`}</span>
          </div>
          <ul className="m-0 flex list-none flex-col divide-y divide-line border-t border-line p-0">
            {report.checks.map((c, idx) => (
              <li key={`${c.name}-${idx}`} className="flex flex-col gap-1 py-2 last:pb-0">
                <div className="flex items-center gap-2">
                  <StatusMark mark={c.passed ? 'ok' : 'bad'} label={c.passed ? 'Passed' : 'Failed'} />
                  <span className="text-[13px] font-medium text-ink">{c.name}</span>
                </div>
                {c.notes && <p className="m-0 pl-6 text-xs leading-relaxed text-ink-2">{c.notes}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {report.bugs.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h3 className="m-0 text-xs font-semibold tracking-wider text-muted uppercase">
            {`Bugs (${report.bugs.length})`}
          </h3>
          <ul className="m-0 flex list-none flex-col divide-y divide-line border-t border-line p-0">
            {report.bugs.map((bug, idx) => (
              <BugItem key={`${bug.title}-${idx}`} bug={bug} />
            ))}
          </ul>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 text-xs text-muted">
        <span className="truncate font-mono" title={report.url}>{report.url}</span>
        <a
          href="#/computer-use"
          className="focus-ring flex-none rounded font-medium text-link no-underline hover:underline"
        >
          {totalErrors > 0 ? 'Inspect Computer Use →' : 'Open Computer Use →'}
        </a>
      </div>
    </Card>
  );
}
