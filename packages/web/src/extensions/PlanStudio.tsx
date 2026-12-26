import { useMemo, useRef, useState } from 'react';
import { checkFailed, decideApproval, type Approval, type SealedArtifact, type Verdict } from '../api.ts';
import type { StudioProps } from '../extension.ts';
import { Markdown } from '../Markdown.tsx';
import { Badge, Button, Card } from '../ui/index.ts';
import { ContentState, useContent } from '../useContent.tsx';
import { FollowNewest, VersionMenu, type VersionItem } from '../VersionMenu.tsx';
import { PLAN_APPROVED_KIND, PLAN_CHANGES_KIND, PLAN_KIND } from './planKinds.ts';

export { PLAN_APPROVED_KIND, PLAN_CHANGES_KIND, PLAN_KIND };

export type PlanComment = { id: string; section: string; body: string };
export type ParsedPlan = { title: string; sections: Array<{ heading: string; body: string }> };

/** Splits plan Markdown into its `# Title` and `## Section` blocks, ignoring headings inside fenced code blocks (including unterminated fences). */
export function parsePlanMarkdown(markdown: string): ParsedPlan {
  const headings: Array<{ level: 1 | 2; text: string; lines: string[] }> = [];
  let inFence = false;
  for (const raw of markdown.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      headings.at(-1)?.lines.push(raw);
      continue;
    }
    const m = !inFence ? /^(#{1,2})\s+(.+)$/.exec(raw) : null;
    if (m && (m[1] === '##' || !headings.some((h) => h.level === 1))) {
      headings.push({ level: m[1]!.length as 1 | 2, text: m[2]!.trim(), lines: [] });
    } else {
      headings.at(-1)?.lines.push(raw);
    }
  }
  const title = headings.find((h) => h.level === 1)?.text ?? '';
  const sections = headings.filter((h) => h.level === 2).map((h) => ({ heading: h.text, body: h.lines.join('\n').trim() }));
  return { title, sections };
}

/** Formats overall feedback + section-pinned comments for the agent and changes card. */
export function formatPlanFeedback(note: string, comments: readonly PlanComment[]): string {
  const parts: string[] = [];
  if (note.trim()) parts.push(note.trim());
  if (comments.length) {
    const payload = JSON.stringify(comments.map((c) => ({ section: c.section, body: c.body })), null, 2);
    parts.push(`\`\`\`plan-review\n${payload}\n\`\`\``);
  }
  return parts.join('\n\n');
}

/** Parses prose and section-pinned comments back out of a `plan-review` rejection reason. */
export function parsePlanFeedback(raw: string): { note: string; comments: Array<{ section: string; body: string }> } {
  const match = /```plan-review\s*\n([\s\S]*?)```/.exec(raw);
  const note = raw.replace(/```plan-review[\s\S]*?```/g, '').trim();
  if (!match?.[1]) return { note, comments: [] };
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    if (!Array.isArray(parsed)) return { note, comments: [] };
    const comments = parsed.flatMap((c) => (
      c && typeof c === 'object' && typeof (c as { section?: unknown }).section === 'string' && typeof (c as { body?: unknown }).body === 'string'
        ? [{ section: (c as { section: string }).section, body: (c as { body: string }).body }]
        : []
    ));
    return { note, comments };
  } catch {
    return { note, comments: [] };
  }
}

function PlanSections({
  parsed,
  canComment,
  activeSection,
  onStartComment,
  onAddComment,
  onCancelComment,
}: {
  parsed: ParsedPlan;
  canComment?: boolean;
  activeSection?: string | null;
  onStartComment?: (heading: string) => void;
  onAddComment?: (heading: string, body: string) => void;
  onCancelComment?: () => void;
}) {
  const [draft, setDraft] = useState('');
  const submit = (heading: string) => {
    if (!draft.trim()) return;
    onAddComment?.(heading, draft.trim());
    setDraft('');
  };
  return (
    <div className="flex flex-col gap-3">
      {parsed.sections.map((s) => (
        <section key={s.heading} aria-label={s.heading} className="rounded-[22px] border border-line bg-surface p-4 shadow-card">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="m-0 text-[14px] font-semibold text-ink">{s.heading}</h3>
            {canComment && onStartComment && (
              <button
                type="button"
                onClick={() => { setDraft(''); onStartComment(s.heading); }}
                className="cursor-pointer rounded-lg border border-line bg-soft px-2 py-0.5 text-[12px] text-ink-2 hover:text-ink"
              >
                Comment
              </button>
            )}
          </div>
          <div className="text-[13.5px] leading-relaxed text-ink"><Markdown text={s.body} /></div>
          {activeSection === s.heading && (
            <div className="mt-3 flex flex-col gap-2 rounded-lg border border-accent/40 bg-soft p-2.5">
              <textarea
                autoFocus
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={`Comment on ${s.heading}…`}
                className="focus-ring rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[13px] text-ink"
              />
              <div className="flex justify-end gap-1.5">
                <Button size="sm" onClick={() => { setDraft(''); onCancelComment?.(); }}>Cancel</Button>
                <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={() => submit(s.heading)}>Add comment</Button>
              </div>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}

/** Standalone implementation plan card used in transcripts and artifact pages. */
export function PlanCard({ artifact }: { artifact: SealedArtifact }) {
  const parsed = useMemo(() => parsePlanMarkdown(artifact.content ?? ''), [artifact.content]);
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-[16px] font-semibold text-ink">{parsed.title || artifact.summary || 'Implementation plan'}</h2>
        <Badge tone="neutral">v{artifact.version}</Badge>
      </div>
      {parsed.sections.length > 0
        ? <PlanSections parsed={parsed} />
        : <div className="text-[13.5px] text-ink"><Markdown text={artifact.content ?? ''} /></div>}
    </Card>
  );
}

/** Renders an `implementation.plan.approved` or `implementation.plan.changes` decision artifact. */
export function PlanDecisionCard({ artifact }: { artifact: SealedArtifact }) {
  const approved = artifact.kind === PLAN_APPROVED_KIND;
  let version: number | undefined;
  let note: string;
  try {
    const parsed = JSON.parse(artifact.content ?? '{}') as { version?: number; note?: string };
    version = parsed.version;
    note = parsed.note ?? '';
  } catch {
    note = artifact.content ?? '';
  }
  const { note: prose, comments } = approved ? { note, comments: [] } : parsePlanFeedback(note);
  return (
    <Card className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Badge tone={approved ? 'success' : 'warning'}>
          {approved ? 'Plan approved' : 'Plan changes requested'}
        </Badge>
        {version && <Badge tone="neutral" className="tabular-nums">v{version}</Badge>}
      </div>
      {prose && !approved && <p className="m-0 text-[13.5px] text-ink">{prose}</p>}
      {comments.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {comments.map((c, i) => (
            <li key={`${c.section}-${i}`} className="rounded-lg border border-line bg-soft px-3 py-2 text-[12.5px]">
              <span className="font-semibold text-ink">{c.section}</span>
              <p className="m-0 mt-0.5 text-ink-2">{c.body}</p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function decisionVersion(artifacts: readonly SealedArtifact[], kind: string): number | undefined {
  const newest = artifacts.filter((a) => a.kind === kind).sort((a, b) => b.version - a.version)[0];
  if (!newest?.content) return undefined;
  try { return (JSON.parse(newest.content) as { version?: number }).version; } catch { return undefined; }
}

function PlanReviewBar({
  sessionKey,
  approval,
  comments,
  onRemoveComment,
  onDecided,
}: {
  sessionKey: string;
  approval: Approval;
  comments: PlanComment[];
  onRemoveComment: (id: string) => void;
  onDecided: (id: string) => void;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const send = async (decision: 'approve' | 'reject') => {
    setBusy(true);
    setError('');
    try {
      const reason = decision === 'reject' ? formatPlanFeedback(note, comments) : (note.trim() || undefined);
      const ok = await decideApproval(sessionKey, approval.id, decision, reason);
      if (!ok) throw new Error('Could not record decision; the proposal may have been superseded.');
      setNote('');
      onDecided(approval.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 border-t border-line bg-surface p-3">
      {comments.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {comments.map((c) => (
            <span key={c.id} className="inline-flex items-center gap-1.5 rounded-full border border-line bg-soft px-2.5 py-0.5 text-[12px] text-ink">
              <strong className="font-semibold">{c.section}:</strong>
              <span className="max-w-[200px] truncate">{c.body}</span>
              <button type="button" aria-label={`Remove comment on ${c.section}`} onClick={() => onRemoveComment(c.id)} className="cursor-pointer border-0 bg-transparent p-0 text-muted hover:text-ink">×</button>
            </span>
          ))}
        </div>
      )}
      <textarea
        rows={2}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Optional note or requested changes…"
        className="focus-ring rounded-xl border border-line bg-soft px-3 py-2 text-[13.5px] text-ink"
      />
      {error && <p role="alert" className="m-0 text-[12.5px] text-danger">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button size="sm" disabled={busy || (!note.trim() && !comments.length)} onClick={() => void send('reject')}>Request changes</Button>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void send('approve')}>Approve plan</Button>
      </div>
    </div>
  );
}

function planMark(version: number, approvedV: number | undefined, changesV: number | undefined, waitingNewest: boolean): VersionItem['mark'] {
  if (approvedV === version) return 'ok';
  if (waitingNewest) return 'you';
  if (changesV === version) return 'bad';
  return 'draft';
}

function PlanStatusBadge({ version, approvedV, changesV, canReview }: { version: number; approvedV?: number; changesV?: number; canReview: boolean }) {
  if (approvedV === version) return <Badge tone="success">Approved</Badge>;
  if (canReview) return <Badge tone="warning">Awaiting approval</Badge>;
  if (changesV === version) return <Badge tone="warning">Changes requested</Badge>;
  return null;
}

function useSelectedPlan(sessionKey: string, artifacts: readonly SealedArtifact[], picked: number | undefined) {
  const plans = useMemo(() => artifacts.filter((a) => a.kind === PLAN_KIND).toSorted((a, b) => a.version - b.version), [artifacts]);
  const newest = plans.at(-1);
  const selected = picked === undefined ? newest : (plans.find((p) => p.version === picked) ?? newest);
  const loaded = useContent(sessionKey, selected);
  return { plans, newest, selected, loaded, content: selected?.content ?? loaded.content };
}

function PlanVerdictSummary({ verdict }: { verdict: Verdict }) {
  const failed = verdict.checks.filter(checkFailed);
  const passed = verdict.checks.filter((c) => !checkFailed(c) && !c.deferred && c.met !== null);
  return (
    <details open={!verdict.passed} className="mb-3 rounded-[22px] border border-line bg-surface px-4 py-2.5 text-[13px] shadow-card">
      <summary className={`cursor-pointer font-medium ${verdict.passed ? 'text-success' : 'text-danger'}`}>
        <span className="inline-flex items-center gap-2">
          <span>{verdict.passed ? 'Double-check passed' : 'Double-check failed'}</span>
          {!verdict.passed && <Badge tone="danger" className="tabular-nums">{failed.length} to fix</Badge>}
        </span>
      </summary>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {failed.map((c) => <Badge key={`${c.criterion}.${c.id}`} tone="warning">{`✗ ${c.label}`}</Badge>)}
        {passed.map((c) => <Badge key={`${c.criterion}.${c.id}`} tone="success">{`✓ ${c.label}`}</Badge>)}
      </div>
    </details>
  );
}

/** Studio pane for reviewing, commenting on, and approving `implementation.plan` versions. */
export function PlanStudio({ sessionKey, artifacts, approvals, decided }: StudioProps) {
  const [picked, setPicked] = useState<number | undefined>(undefined);
  const [activeSection, setActiveSection] = useState<string | null>(null);
  const [comments, setComments] = useState<PlanComment[]>([]);
  const nextCommentId = useRef(0);
  const { plans, newest, selected, loaded, content } = useSelectedPlan(sessionKey, artifacts, picked);

  const pending = approvals.find((a) => a.tool === 'propose_plan' && !a.approving);
  const approvedV = decisionVersion(artifacts, PLAN_APPROVED_KIND);
  const changesV = decisionVersion(artifacts, PLAN_CHANGES_KIND);
  const items: VersionItem[] = plans.map((p) => ({
    id: p.version,
    short: `v${p.version}`,
    mark: planMark(p.version, approvedV, changesV, Boolean(pending && newest?.version === p.version)),
  }));

  if (!selected) {
    return <div className="flex h-full items-center justify-center p-6 text-[13.5px] text-muted">Waiting for implementation plan…</div>;
  }

  const parsed = content !== undefined ? parsePlanMarkdown(content) : undefined;
  const isNewest = newest?.version === selected.version;
  const canReview = Boolean(pending && isNewest);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-canvas">
      <div className="flex items-center justify-between gap-2 border-b border-line bg-surface px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="m-0 truncate text-[15px] font-semibold text-ink">{parsed?.title || selected.summary || 'Implementation plan'}</h2>
          <PlanStatusBadge version={selected.version} approvedV={approvedV} changesV={changesV} canReview={canReview} />
        </div>
        <div className="flex flex-none items-center gap-1">
          {!isNewest && newest && <FollowNewest onClick={() => setPicked(undefined)} />}
          {items.length > 0 && <VersionMenu name="Plan version" items={items} value={selected.version} onPick={(v) => setPicked(v)} />}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {selected.verdict && <PlanVerdictSummary verdict={selected.verdict} />}
        {parsed
          ? (
            <PlanSections
              parsed={parsed}
              canComment={canReview}
              activeSection={activeSection}
              onStartComment={setActiveSection}
              onCancelComment={() => setActiveSection(null)}
              onAddComment={(section, body) => {
                nextCommentId.current += 1;
                setComments((prev) => [...prev, { id: `${section}-${nextCommentId.current}`, section, body }]);
                setActiveSection(null);
              }}
            />
          )
          : <ContentState what={`v${selected.version}`} {...loaded} />}
      </div>
      {canReview && pending && (
        <PlanReviewBar
          sessionKey={sessionKey}
          approval={pending}
          comments={comments}
          onRemoveComment={(id) => setComments((prev) => prev.filter((c) => c.id !== id))}
          onDecided={(id) => { setComments([]); setActiveSection(null); decided(id); }}
        />
      )}
    </div>
  );
}
