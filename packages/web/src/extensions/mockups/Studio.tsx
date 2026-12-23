import { useContext, useMemo, useState } from 'react';
import { decideApproval, type Approval } from '../../api.ts';
import { SessionKeyContext, type StudioProps } from '../../extension.ts';
import { ActionMenu, Badge, Button, Card, MenuItem } from '../../ui/index.ts';
import { ContentState, useContent } from '../../useContent.tsx';
import { FollowNewest, VersionMenu, type VersionItem } from '../../VersionMenu.tsx';
import { MockupFrame, type PickedElement, type ThemeMode, type ViewportMode } from './MockupFrame.tsx';
import { formatMockupReview, loadDraftComments, parseMockupReview, saveDraftComments, type ReviewComment } from './review.ts';

const MOCKUP_KIND = 'mockup.html';
const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;

const VIEWPORT_ICONS: ReadonlyArray<readonly [ViewportMode, string, string]> = [
  ['desktop', 'Desktop', 'M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5zM8 20h8M12 16v4'],
  ['tablet', 'Tablet', 'M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM12 17h.01'],
  ['mobile', 'Mobile', 'M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM12 17h.01'],
];

const STANDING_LABELS: Record<string, string> = {
  draft: 'Draft',
  proposed: 'Waiting on you',
  changes_requested: 'Changes requested',
  approved: 'Approved',
};

const titleOf = (html: string | undefined, fallback = 'UI mockup') => {
  const m = html ? TITLE_RE.exec(html) : null;
  return m?.[1]?.replace(/\s+/g, ' ').trim() || fallback;
};

const defaultViewport = (): ViewportMode =>
  typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth < 640 ? 'mobile' : 'desktop';

const defaultTheme = (): ThemeMode => {
  if (typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark') return 'dark';
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark';
  return 'light';
};

const TOOL_BTN = 'focus-ring inline-flex h-9 w-9 flex-none cursor-pointer items-center justify-center rounded-[8px] border transition sm:h-8 sm:w-8';

function ToolIcon({ d }: { d: string }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function ViewportThemeControls({
  viewport,
  theme,
  onViewport,
  onTheme,
}: {
  viewport: ViewportMode;
  theme: ThemeMode;
  onViewport: (v: ViewportMode) => void;
  onTheme: (t: ThemeMode) => void;
}) {
  const nextTheme: ThemeMode = theme === 'dark' ? 'light' : 'dark';
  return (
    <>
      <div role="group" aria-label="Viewport" className="inline-flex flex-none items-center gap-0.5 rounded-[10px] border border-line bg-soft p-[2px]">
        {VIEWPORT_ICONS.map(([v, label, d]) => {
          const active = viewport === v;
          return (
            <button
              key={v}
              type="button"
              aria-label={label}
              aria-pressed={active}
              title={label}
              onClick={() => onViewport(v)}
              className={`focus-ring inline-flex h-8 w-8 flex-none cursor-pointer items-center justify-center rounded-[7px] border-0 transition sm:h-7 sm:w-7 ${active ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted hover:text-ink'}`}
            >
              <ToolIcon d={d} />
            </button>
          );
        })}
      </div>
      <button
        type="button"
        aria-label={`Switch to ${nextTheme} theme`}
        title={`Switch to ${nextTheme} theme`}
        onClick={() => onTheme(nextTheme)}
        className={`${TOOL_BTN} border-line bg-surface text-ink-2 hover:bg-soft hover:text-ink`}
      >
        <ToolIcon d={theme === 'dark' ? 'M12 3v2M12 19v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M3 12h2M19 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z' : 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z'} />
      </button>
    </>
  );
}

/** Standalone HTML mockup viewer used in artifact panes and direct artifact pages. */
export function StandaloneMockup({ html, title }: { html: string; title?: string }) {
  const [viewport, setViewport] = useState<ViewportMode>(defaultViewport);
  const [theme, setTheme] = useState<ThemeMode>(defaultTheme);
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <ViewportThemeControls viewport={viewport} theme={theme} onViewport={setViewport} onTheme={setTheme} />
      </div>
      <MockupFrame html={html} title={title ?? titleOf(html)} viewport={viewport} theme={theme} minHeight={460} />
    </div>
  );
}

/** Renders an approved mockup record by loading the approved mockup.html version. */
export function ApprovedMockup({ approval }: { approval: { version: number; hash?: string; title?: string } }) {
  const sessionKey = useContext(SessionKeyContext) ?? '';
  const loaded = useContent(sessionKey, { kind: MOCKUP_KIND, version: approval.version, hash: approval.hash ?? `v${approval.version}`, sealedAt: 0 });
  if (loaded.content === undefined) return <ContentState what={`v${approval.version}`} {...loaded} />;
  return (
    <div className="flex flex-col gap-2.5">
      <div><Badge tone="success">Approved v{approval.version}</Badge></div>
      <StandaloneMockup html={loaded.content} title={approval.title} />
    </div>
  );
}

/** Renders a mockup.changes artifact showing the reviewer note and pinned element comments. */
export function ChangesRequestedCard({ content }: { content: string }) {
  let note: string;
  let version: number | undefined;
  try {
    const parsed = JSON.parse(content) as { note?: string; version?: number };
    note = parsed.note ?? '';
    version = parsed.version;
  } catch {
    note = content;
  }
  const { note: prose, comments } = parseMockupReview(note);
  return (
    <Card className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <Badge tone="warning">Changes requested{version ? ` · v${version}` : ''}</Badge>
      </div>
      {prose && <p className="m-0 text-sm text-ink">{prose}</p>}
      {comments.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {comments.map((c, i) => (
            <li key={`${c.anchor}-${i}`} className="rounded-lg border border-line bg-soft px-3 py-2 text-xs">
              <span className="font-mono font-semibold text-ink">{c.label}</span>
              <p className="m-0 mt-0.5 text-ink-2">{c.body}</p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function CommentComposer({ picked, onAdd, onCancel }: { picked: PickedElement; onAdd: (body: string) => void; onCancel: () => void }) {
  const [body, setBody] = useState('');
  const submit = () => {
    if (!body.trim()) return;
    onAdd(body.trim());
    setBody('');
  };
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-accent/40 bg-surface p-3 shadow-card">
      <span className="truncate font-mono text-xs font-semibold text-accent-ink">Pin on {picked.label}</span>
      {picked.snippet && <p className="m-0 truncate text-xs text-muted">“{picked.snippet}”</p>}
      <textarea
        autoFocus
        rows={2}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="What should change here?"
        className="focus-ring rounded-lg border border-line bg-soft px-2.5 py-1.5 text-sm text-ink"
      />
      <div className="flex justify-end gap-1.5">
        <Button size="sm" onClick={onCancel}>Cancel</Button>
        <Button size="sm" variant="primary" disabled={!body.trim()} onClick={submit}>Add comment</Button>
      </div>
    </div>
  );
}

function DraftCommentPills({ comments, onRemove }: { comments: ReviewComment[]; onRemove: (id: string) => void }) {
  if (!comments.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {comments.map((c) => (
        <span key={c.id} className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-xs text-ink shadow-card">
          <strong className="font-mono font-semibold text-accent-ink">{c.label}</strong>
          <span className="max-w-52 truncate text-ink-2" title={c.body}>{c.body}</span>
          <button
            type="button"
            aria-label={`Remove comment on ${c.label}`}
            onClick={() => onRemove(c.id)}
            className="cursor-pointer border-0 bg-transparent p-0 text-muted hover:text-ink"
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );
}

function approvalCopy(proposal: Approval | undefined, versionLabel: string, standing: string, running: boolean) {
  if (proposal) return { headline: `${versionLabel} waits on you`, detail: 'Pin comments or approve this revision.' };
  if (standing === 'approved') return { headline: `${versionLabel} is approved`, detail: 'Message the agent in chat for a new revision.' };
  if (running) return { headline: `Drafting ${versionLabel}…`, detail: 'Generating the next revision.' };
  return { headline: `${versionLabel} · ${STANDING_LABELS[standing] ?? standing}`, detail: 'Send a message in chat to iterate.' };
}

function ApprovalBar({
  proposal,
  versionLabel,
  standing,
  running,
  comments,
  sessionKey,
  decided,
  onClearComments,
}: {
  proposal: Approval | undefined;
  versionLabel: string;
  standing: string;
  running: boolean;
  comments: ReviewComment[];
  sessionKey: string;
  decided: (id: string) => void;
  onClearComments: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [err, setErr] = useState('');

  const runDecision = async (decision: 'approve' | 'reject') => {
    if (!proposal) return;
    setErr('');
    setBusy(decision);
    try {
      const reason = decision === 'reject' ? formatMockupReview(note, comments) : undefined;
      const ok = await decideApproval(sessionKey, proposal.id, decision, reason);
      if (!ok) {
        setErr('This proposal is no longer waiting on you.');
        return;
      }
      if (decision === 'reject') {
        onClearComments();
        setNote('');
        setAsking(false);
      }
      decided(proposal.id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const copy = approvalCopy(proposal, versionLabel, standing, running);
  const sendLabel = comments.length ? `Send ${comments.length} ${comments.length === 1 ? 'comment' : 'comments'}` : 'Send request';

  return (
    <div className="flex flex-none flex-col gap-2 rounded-xl border border-line bg-surface px-3 py-2 shadow-card sm:px-3.5 sm:py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="m-0 text-[13px] font-semibold text-ink sm:text-sm">{copy.headline}</p>
          <p className="m-0 hidden text-xs text-muted sm:block">{copy.detail}</p>
        </div>
        {proposal && (
          <div className="flex flex-none items-center gap-1.5">
            <Button size="sm" disabled={busy !== null} onClick={() => setAsking((v) => !v)}>
              {comments.length ? `Request changes (${comments.length})` : 'Request changes'}
            </Button>
            <Button size="sm" variant="primary" disabled={busy !== null} onClick={() => void runDecision('approve')}>
              {busy === 'approve' ? 'Approving…' : 'Approve'}
            </Button>
          </div>
        )}
      </div>
      {asking && proposal && (
        <div className="flex flex-col gap-2 border-t border-line pt-2.5">
          <textarea
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={comments.length ? 'Optional overall note to send with your pinned comments…' : 'Describe what should change in the next revision…'}
            className="focus-ring rounded-lg border border-line bg-soft px-2.5 py-1.5 text-sm text-ink"
          />
          <div className="flex justify-end gap-1.5">
            <Button size="sm" onClick={() => setAsking(false)}>Cancel</Button>
            <Button size="sm" variant="primary" disabled={busy !== null || (!note.trim() && !comments.length)} onClick={() => void runDecision('reject')}>
              {busy === 'reject' ? 'Sending…' : sendLabel}
            </Button>
          </div>
        </div>
      )}
      {err && <p role="alert" className="m-0 text-xs text-danger">{err}</p>}
    </div>
  );
}

function downloadHtmlFile(html: string, version: number): void {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${titleOf(html, 'mockup').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-v${version}.html`;
  a.click();
  URL.revokeObjectURL(url);
}

function StudioToolbar({
  items,
  activeVersion,
  newestVersion,
  viewport,
  theme,
  commentMode,
  showSource,
  copied,
  onPickVersion,
  onFollowNewest,
  onViewport,
  onTheme,
  onToggleComment,
  onToggleSource,
  onCopy,
  onDownload,
}: {
  items: VersionItem[];
  activeVersion: number;
  newestVersion: number;
  viewport: ViewportMode;
  theme: ThemeMode;
  commentMode: boolean;
  showSource: boolean;
  copied: boolean;
  onPickVersion: (n: number) => void;
  onFollowNewest: () => void;
  onViewport: (v: ViewportMode) => void;
  onTheme: (t: ThemeMode) => void;
  onToggleComment: () => void;
  onToggleSource: () => void;
  onCopy: () => void;
  onDownload: () => void;
}) {
  const toggleCls = (active: boolean) =>
    `${TOOL_BTN} ${active ? 'border-accent bg-soft text-accent-ink' : 'border-line bg-surface text-ink-2 hover:bg-soft hover:text-ink'}`;

  return (
    <div className="flex flex-none flex-wrap items-center justify-between gap-1.5 sm:gap-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <VersionMenu name="Version" items={items} value={activeVersion} onPick={onPickVersion} />
        {activeVersion !== newestVersion && <FollowNewest onClick={onFollowNewest} />}
      </div>
      <div className="flex flex-none items-center gap-1.5">
        <ViewportThemeControls viewport={viewport} theme={theme} onViewport={onViewport} onTheme={onTheme} />
        <button
          type="button"
          aria-label={commentMode ? 'Commenting' : 'Comment'}
          aria-pressed={commentMode}
          title={commentMode ? 'Exit comment mode' : 'Pin comments on elements'}
          onClick={onToggleComment}
          className={toggleCls(commentMode)}
        >
          <ToolIcon d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8zM9 12h6M12 9v6" />
        </button>
        <button
          type="button"
          aria-label="HTML"
          aria-pressed={showSource}
          title={showSource ? 'Show preview' : 'View HTML source'}
          onClick={onToggleSource}
          className={toggleCls(showSource)}
        >
          <ToolIcon d="M8 8l-4 4 4 4M16 8l4 4-4 4M14 5l-4 14" />
        </button>
        {copied && <span role="status" className="text-[11px] font-medium text-accent-ink">Copied</span>}
        <ActionMenu label="Mockup actions" widthClass="min-w-40">
          <MenuItem onSelect={onCopy}>{copied ? 'Copied HTML' : 'Copy HTML'}</MenuItem>
          <MenuItem onSelect={onDownload}>Download HTML</MenuItem>
        </ActionMenu>
      </div>
    </div>
  );
}

function StudioCanvas({
  html,
  version,
  loaded,
  showSource,
  viewport,
  theme,
  commentMode,
  onPick,
}: {
  html: string | undefined;
  version: number;
  loaded: ReturnType<typeof useContent>;
  showSource: boolean;
  viewport: ViewportMode;
  theme: ThemeMode;
  commentMode: boolean;
  onPick: (el: PickedElement) => void;
}) {
  if (html === undefined) return <ContentState what={`v${version}`} {...loaded} />;
  if (showSource) {
    return <pre className="m-0 overflow-x-auto rounded-xl border border-line bg-surface p-3.5 font-mono text-xs leading-relaxed text-ink shadow-card">{html}</pre>;
  }
  return <MockupFrame html={html} title={titleOf(html, `Mockup v${version}`)} viewport={viewport} theme={theme} commentMode={commentMode} onPick={onPick} minHeight={320} />;
}

function EmptyStudio({ running, activity }: { running: boolean; activity: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
      <p className="m-0 text-sm font-medium text-ink">{running ? (activity || 'Designing your mockup…') : 'No mockup version yet'}</p>
      <p className="m-0 max-w-sm text-xs text-muted">
        Once the agent writes <code className="font-mono">artifacts/mockup.html</code> and submits it, the live interactive preview appears here.
      </p>
    </div>
  );
}

function CommentHintBar({ onGeneralNote }: { onGeneralNote: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/30 bg-soft px-3 py-1.5 text-xs text-ink-2">
      <span>Click any element in the mockup to pin a comment.</span>
      <button type="button" onClick={onGeneralNote} className="cursor-pointer border-0 bg-transparent font-medium text-accent-ink hover:underline">
        Add general note
      </button>
    </div>
  );
}

function useDraftComments(sessionKey: string, version: number): [ReviewComment[], (next: ReviewComment[]) => void] {
  const key = `${sessionKey}:${version}`;
  const [state, setState] = useState<{ key: string; items: ReviewComment[] }>(() => ({
    key,
    items: version ? loadDraftComments(sessionKey, version) : [],
  }));
  let items = state.items;
  if (state.key !== key) {
    items = version ? loadDraftComments(sessionKey, version) : [];
    setState({ key, items });
  }
  const update = (next: ReviewComment[]) => {
    if (!version) return;
    saveDraftComments(sessionKey, version, next);
    setState({ key, items: next });
  };
  return [items, update];
}

const findProposal = (approvals: Approval[], version: number) =>
  approvals.find((a) => a.tool === 'propose_mockup' && Number((a.args as { version?: unknown })?.version) === version);

/** Interactive split-pane Mockup Studio rendered beside the chat transcript for mockups:* sessions. */
export function MockupStudio({ sessionKey, artifacts, approvals, running, decided, activity, stand }: StudioProps) {
  const versions = useMemo(() => artifacts.filter((a) => a.kind === MOCKUP_KIND).sort((a, b) => a.version - b.version), [artifacts]);
  const newest = versions.at(-1);
  const [selectedVer, setSelectedVer] = useState<number | undefined>(undefined);
  const active = versions.find((v) => v.version === selectedVer) ?? newest;

  const [viewport, setViewport] = useState<ViewportMode>(defaultViewport);
  const [theme, setTheme] = useState<ThemeMode>(defaultTheme);
  const [commentMode, setCommentMode] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [picked, setPicked] = useState<PickedElement | null>(null);

  const viewingNewest = active !== undefined && active.version === newest?.version;
  const [comments, updateComments] = useDraftComments(sessionKey, newest?.version ?? 0);

  const ownContent = viewingNewest ? active.content : undefined;
  const loaded = useContent(sessionKey, ownContent !== undefined ? undefined : active);
  const html = ownContent ?? loaded.content;

  if (!active || !newest) return <EmptyStudio running={running} activity={activity} />;

  const activeCommentMode = viewingNewest && commentMode;
  const proposal = findProposal(approvals, newest.version);
  const items: VersionItem[] = versions.map((v) => {
    const s = stand(v);
    return { id: v.version, short: `v${v.version}`, mark: s?.mark ?? 'draft', status: s?.status ?? 'Draft' };
  });

  const handleCopy = async () => {
    if (!html) return;
    await navigator.clipboard?.writeText(html).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-2.5 sm:gap-3 sm:p-4">
      <StudioToolbar
        items={items}
        activeVersion={active.version}
        newestVersion={newest.version}
        viewport={viewport}
        theme={theme}
        commentMode={activeCommentMode}
        showSource={showSource}
        copied={copied}
        onPickVersion={(n) => {
          setPicked(null);
          setSelectedVer(n === newest.version ? undefined : n);
        }}
        onFollowNewest={() => {
          setPicked(null);
          setSelectedVer(undefined);
        }}
        onViewport={setViewport}
        onTheme={setTheme}
        onToggleComment={() => {
          if (!viewingNewest) setSelectedVer(undefined);
          setShowSource(false);
          setCommentMode(!activeCommentMode);
        }}
        onToggleSource={() => { setCommentMode(false); setShowSource((v) => !v); }}
        onCopy={() => void handleCopy()}
        onDownload={() => html && downloadHtmlFile(html, active.version)}
      />

      {activeCommentMode && !picked && <CommentHintBar onGeneralNote={() => setPicked({ anchor: 'page', label: 'Whole page' })} />}

      {viewingNewest && picked && (
        <CommentComposer
          picked={picked}
          onCancel={() => setPicked(null)}
          onAdd={(body) => {
            updateComments([...comments, { id: `${Date.now()}-${comments.length}`, anchor: picked.anchor, label: picked.label, snippet: picked.snippet, body }]);
            setPicked(null);
          }}
        />
      )}

      <DraftCommentPills comments={comments} onRemove={(id) => updateComments(comments.filter((x) => x.id !== id))} />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <StudioCanvas html={html} version={active.version} loaded={loaded} showSource={showSource} viewport={viewport} theme={theme} commentMode={activeCommentMode} onPick={setPicked} />
      </div>

      <ApprovalBar
        proposal={proposal}
        versionLabel={`v${newest.version}`}
        standing={stand(newest)?.state ?? 'draft'}
        running={running}
        comments={comments}
        sessionKey={sessionKey}
        decided={decided}
        onClearComments={() => updateComments([])}
      />
    </div>
  );
}
