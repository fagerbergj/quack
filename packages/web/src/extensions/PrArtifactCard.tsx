import { useMemo } from 'react';
import { checkFailed, type Check, type SealedArtifact } from '../api.ts';
import { Markdown } from '../Markdown.tsx';
import { Badge, Card, DisclosureCard, StatusMark, VerdictCheckRows } from '../ui/index.ts';

export const PR_ARTIFACT_KIND = 'github.pr';

export type PrArtifactData = {
  title: string;
  body: string;
  repository: string;
  baseRef: string;
  headRef: string;
  baseSha?: string;
  headSha: string;
  commits: string[];
  diffStat?: string;
  issueNumber?: number;
  planVersion?: number;
  prNumber?: number;
  prUrl?: string;
  state: 'draft' | 'open' | 'updated';
};

type RubricCheckView = { id?: string; label?: string; passed?: boolean; met?: boolean | number | null; weight?: number | 'gate'; deferred?: string };

const STATE_LABEL: Record<PrArtifactData['state'], { text: string; tone: 'success' | 'warning' | 'neutral' }> = {
  open: { text: 'Open PR', tone: 'success' },
  updated: { text: 'Updated PR', tone: 'success' },
  draft: { text: 'Draft PR', tone: 'neutral' },
};

const CHIP = 'rounded-lg bg-soft px-2 py-0.5 font-mono text-[12px] text-ink-2';
const SUMMARY = 'focus-ring flex min-h-11 cursor-pointer items-center rounded-lg text-[13px] font-semibold text-ink sm:min-h-8';

function parsePr(content: string | undefined): PrArtifactData | undefined {
  if (!content) return undefined;
  try {
    const raw = JSON.parse(content) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || typeof raw.title !== 'string' || typeof raw.repository !== 'string') return undefined;
    if (typeof raw.headSha !== 'string' || !Array.isArray(raw.commits)) return undefined;
    return raw as unknown as PrArtifactData;
  } catch {
    return undefined;
  }
}

function rubricChecks(verdict: SealedArtifact['verdict']): Array<{ label: string; passed: boolean }> {
  const raw = (verdict as { checks?: RubricCheckView[] } | null | undefined)?.checks;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((c) => {
    const label = typeof c.label === 'string' ? c.label : c.id;
    if (!label || c.deferred) return [];
    if (typeof c.passed === 'boolean') return [{ label, passed: c.passed }];
    if (c.met === null || c.met === undefined) return [];
    const passed = c.weight !== undefined ? !checkFailed(c as Check) : Boolean(c.met);
    return [{ label, passed }];
  });
}

/** Structured card for a sealed `github.pr` artifact with branch metadata, rubric checks, commits, and diffstat. */
export function PrArtifactCard({ artifact }: { artifact: SealedArtifact }) {
  const data = useMemo(() => parsePr(artifact.content), [artifact.content]);
  if (!data) return null;
  const state = STATE_LABEL[data.state] ?? STATE_LABEL.open;
  const url = data.prUrl ?? artifact.links?.find((l) => l.url)?.url;
  const checks = rubricChecks(artifact.verdict);
  const passedCount = checks.filter((c) => c.passed).length;
  const allPassed = passedCount === checks.length;

  return (
    <div className="flex flex-col gap-3">
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-muted">
              <span className="font-mono">{data.repository}</span>
              {data.issueNumber && <Badge tone="neutral">Closes #{data.issueNumber}</Badge>}
              {data.planVersion && <Badge tone="neutral" className="tabular-nums">Plan v{data.planVersion}</Badge>}
            </div>
            <h3 className="m-0 text-[15.5px] font-semibold leading-snug text-ink">{data.title}</h3>
          </div>
          <div className="flex flex-none items-center gap-2">
            <Badge tone={state.tone}>{state.text}</Badge>
            {url && (
              <a href={url} target="_blank" rel="noopener noreferrer" className="focus-ring inline-flex min-h-11 items-center rounded-lg px-1 text-[12.5px] font-medium text-link no-underline hover:underline sm:min-h-0">
                GitHub ↗
              </a>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-ink-2">
          <span className={CHIP}>{data.headRef}</span>
          <span aria-hidden="true">→</span>
          <span className={CHIP}>{data.baseRef}</span>
          <span className="font-mono text-muted">{data.headSha.slice(0, 7)}</span>
        </div>

        {data.body && (
          <details open className="border-t border-line pt-1.5">
            <summary className={SUMMARY}>Description</summary>
            <div className="mt-1.5 text-[13.5px] leading-relaxed text-ink"><Markdown text={data.body} /></div>
          </details>
        )}

        {data.commits.length > 0 && (
          <details className="border-t border-line pt-1.5">
            <summary className={SUMMARY}>Commits ({data.commits.length})</summary>
            <ul className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0 font-mono text-[12px] text-ink-2">
              {data.commits.map((c) => <li key={c}>{c}</li>)}
            </ul>
          </details>
        )}

        {data.diffStat && (
          <details className="border-t border-line pt-1.5">
            <summary className={SUMMARY}>Diffstat</summary>
            <pre className="m-0 mt-1.5 overflow-x-auto rounded-lg bg-soft p-2.5 font-mono text-[12px] text-ink-2">{data.diffStat}</pre>
          </details>
        )}
      </Card>

      {checks.length > 0 && (
        <DisclosureCard
          title="Rubric checks"
          defaultOpen={!allPassed}
          keepMounted
          meta={
            <>
              <span className="text-muted">{passedCount}/{checks.length}</span>
              <StatusMark mark={allPassed ? 'ok' : 'bad'} label={allPassed ? 'Passed' : 'Failed'} />
            </>
          }
        >
          <VerdictCheckRows label="PR rubric checks" rows={checks.map((c) => ({ key: c.label, label: c.label, ok: c.passed }))} />
        </DisclosureCard>
      )}
    </div>
  );
}
