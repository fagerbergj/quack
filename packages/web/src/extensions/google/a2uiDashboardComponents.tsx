import { createComponentImplementation, type ReactCatalogComponent } from '@a2ui/react';
import type { CatalogApi } from '@a2ui/web_core';
import { useContext, useState, type ReactNode } from 'react';
import { Markdown } from '../../Markdown.tsx';
import { Badge, Button, type BadgeTone } from '../../ui/index.ts';
import { A2uiActionContext } from './a2uiActions.ts';

type Tone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger';
type CalloutTone = 'info' | 'success' | 'warning' | 'danger';
type EmailAction = 'archive' | 'mark_read' | 'trash';
type TriageState = 'idle' | 'archived' | 'read' | 'trashed';

const TONE_BG: Record<Tone, string> = {
  neutral: 'bg-line-strong',
  accent: 'bg-accent',
  info: 'bg-info',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
};

const CALLOUT_STYLES: Record<CalloutTone, { wrap: string; icon: string; path: string }> = {
  info: { wrap: 'border-info/30 bg-info-bg/50', icon: 'text-info', path: 'M12 16v-4m0-4h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' },
  success: { wrap: 'border-success/30 bg-success-bg/50', icon: 'text-success', path: 'M9 12l2 2 4-4m6 2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' },
  warning: { wrap: 'border-warning/30 bg-warning-bg/60', icon: 'text-warning', path: 'M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z' },
  danger: { wrap: 'border-danger/30 bg-danger-bg/60', icon: 'text-danger', path: 'M12 9v4m0 4h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' },
};

const GRID_COLS: Record<number, string> = {
  2: 'grid-cols-1 sm:grid-cols-2',
  3: 'grid-cols-1 sm:grid-cols-3',
  4: 'grid-cols-2 sm:grid-cols-4',
};

const strProp = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const asTone = (v: unknown): Tone => (v === 'accent' || v === 'info' || v === 'success' || v === 'warning' || v === 'danger' ? v : 'neutral');
const asBadgeTone = (v: unknown): BadgeTone => (v === 'merged' ? 'merged' : asTone(v));
const asCalloutTone = (v: unknown): CalloutTone => (v === 'success' || v === 'warning' || v === 'danger' ? v : 'info');

function initialsOf(sender: string): string {
  const parts = sender.replace(/<[^>]*>/g, '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts.at(-1)?.[0] ?? ''}`.toUpperCase();
}

function SvgIcon({ path, className = 'text-ink-2' }: { path: string; className?: string }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-none ${className}`}>
      <path d={path} />
    </svg>
  );
}

type RenderChildren = (children: unknown, buildChild: (id: string, basePath?: string) => ReactNode) => ReactNode;

function EmailRowActions({
  allowed,
  busy,
  triage,
  confirmTrash,
  replyPrompt,
  replyLabel,
  sentReply,
  onReply,
  onArchive,
  onMarkRead,
  onTrash,
  setConfirmTrash,
}: {
  allowed: EmailAction[];
  busy: string | null;
  triage: TriageState;
  confirmTrash: boolean;
  replyPrompt: string;
  replyLabel: string;
  sentReply: boolean;
  onReply: () => void;
  onArchive: () => void;
  onMarkRead: () => void;
  onTrash: () => void;
  setConfirmTrash: (v: boolean) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1 pl-11">
      {replyPrompt && (
        <Button size="sm" variant="secondary" disabled={busy !== null} onClick={onReply}>
          {busy === 'reply' ? 'Sending…' : sentReply ? 'Sent to Home' : replyLabel}
        </Button>
      )}
      {allowed.includes('archive') && (
        <Button size="sm" variant="secondary" disabled={busy !== null} onClick={onArchive}>
          {busy === 'archive' ? 'Archiving…' : 'Archive'}
        </Button>
      )}
      {allowed.includes('mark_read') && triage !== 'read' && (
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={onMarkRead}>
          {busy === 'read' ? 'Marking…' : 'Mark read'}
        </Button>
      )}
      {allowed.includes('trash') && !confirmTrash && (
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirmTrash(true)} className="text-muted hover:text-ink">
          Trash
        </Button>
      )}
      {allowed.includes('trash') && confirmTrash && (
        <>
          <Button size="sm" variant="danger" disabled={busy !== null} onClick={onTrash}>
            {busy === 'trash' ? 'Trashing…' : 'Confirm trash'}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirmTrash(false)}>
            Cancel
          </Button>
        </>
      )}
    </div>
  );
}

const allowedEmailActions = (raw: unknown): EmailAction[] =>
  Array.isArray(raw) ? raw.filter((a): a is EmailAction => a === 'archive' || a === 'mark_read' || a === 'trash') : ['archive', 'mark_read', 'trash'];

function EmailRowHeader({ sender, badge, tone, isRead, account, time }: {
  sender: string; badge: string; tone: BadgeTone; isRead: boolean; account: string; time: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="truncate text-[13px] font-semibold text-ink">{sender}</span>
        {badge && <Badge tone={tone}>{badge}</Badge>}
        {isRead && <Badge tone="success">Read</Badge>}
      </div>
      {(time || account) && (
        <div className="flex flex-none items-center gap-1.5">
          {account && <span className="rounded-full bg-soft px-2 py-0.5 text-[11px] text-muted">{account}</span>}
          {time && <span className="text-[11px] text-muted tabular-nums">{time}</span>}
        </div>
      )}
    </div>
  );
}

function EmailRowView({ props }: { props: Record<string, unknown> }) {
  const dispatch = useContext(A2uiActionContext);
  const [triage, setTriage] = useState<TriageState>('idle');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [sentReply, setSentReply] = useState(false);
  const [err, setErr] = useState('');

  const sender = strProp(props.sender) || 'Unknown sender';
  const subject = strProp(props.subject);
  const summary = strProp(props.summary);
  const time = strProp(props.time);
  const account = strProp(props.account);
  const threadId = strProp(props.threadId);
  const badge = strProp(props.badge);
  const replyPrompt = strProp(props.replyPrompt);

  const run = async (key: string, actionName: string, ctx: Record<string, unknown>, nextState?: TriageState) => {
    setErr('');
    setBusy(key);
    try {
      await dispatch(actionName, ctx, { inlineError: true });
      if (nextState) setTriage(nextState);
      if (key === 'reply') setSentReply(true);
      setConfirmTrash(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  if (triage === 'archived' || triage === 'trashed') {
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-soft/70 px-3.5 py-2.5 text-xs text-ink-2">
        <span className="min-w-0 truncate line-through">
          <strong className="font-medium text-ink">{sender}</strong> — {subject}
        </span>
        <Badge tone={triage === 'archived' ? 'success' : 'neutral'}>{triage === 'archived' ? 'Archived' : 'Trashed'}</Badge>
      </div>
    );
  }

  return (
    <article className={`flex flex-col gap-2.5 rounded-[22px] border border-line bg-surface p-4 shadow-card transition ${triage === 'read' ? 'opacity-75' : ''}`}>
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className="mt-0.5 flex h-8 w-8 flex-none items-center justify-center rounded-full border border-line bg-soft text-[11px] font-semibold tracking-tight text-ink-2">
          {initialsOf(sender)}
        </span>
        <div className="min-w-0 flex-1">
          <EmailRowHeader sender={sender} badge={badge} tone={asTone(props.tone)} isRead={triage === 'read'} account={account} time={time} />
          <p className="m-0 mt-0.5 text-sm font-medium text-ink">{subject}</p>
          {summary && <p className="m-0 mt-1 text-[13px] leading-snug text-ink-2">{summary}</p>}
        </div>
      </div>
      <EmailRowActions
        allowed={allowedEmailActions(props.actions)}
        busy={busy}
        triage={triage}
        confirmTrash={confirmTrash}
        replyPrompt={replyPrompt}
        replyLabel={strProp(props.replyLabel) || 'Draft reply'}
        sentReply={sentReply}
        onReply={() => void run('reply', 'ask_quack', { prompt: replyPrompt })}
        onArchive={() => void run('archive', 'gmail_archive', { account, threadId }, 'archived')}
        onMarkRead={() => void run('read', 'gmail_mark_read', { account, threadId }, 'read')}
        onTrash={() => void run('trash', 'gmail_trash', { account, threadId }, 'trashed')}
        setConfirmTrash={setConfirmTrash}
      />
      {err && <p role="alert" className="m-0 pl-11 text-xs text-danger">{err}</p>}
    </article>
  );
}

/** Creates React implementations for Quack's custom A2UI dashboard components bound to `schemaCatalog`. */
export function buildQuackDashboardComponents(schemaCatalog: CatalogApi, renderChildren: RenderChildren): ReactCatalogComponent[] {
  const apiOf = (name: string) => {
    const api = schemaCatalog.components.get(name);
    if (!api) throw new Error(`Missing A2UI schema for ${name}`);
    return api;
  };

  const A2uiGrid = createComponentImplementation(apiOf('Grid'), ({ props, buildChild }) => {
    const p = props as Record<string, unknown>;
    const cols = typeof p.columns === 'number' && GRID_COLS[p.columns] ? GRID_COLS[p.columns] : GRID_COLS[2];
    return <div className={`grid min-w-0 gap-2.5 ${cols}`}>{renderChildren(p.children, buildChild)}</div>;
  });

  const A2uiStatTile = createComponentImplementation(apiOf('StatTile'), ({ props }) => {
    const p = props as Record<string, unknown>;
    const tone = asTone(p.tone);
    const detail = strProp(p.detail);
    return (
      <div className="flex min-w-0 flex-col gap-0.5 rounded-[22px] border border-line bg-surface px-4 py-3 shadow-card">
        <div className="flex items-center gap-1.5">
          <span aria-hidden="true" className={`h-1.5 w-1.5 flex-none rounded-full ${TONE_BG[tone]}`} />
          <span className="truncate text-[11px] font-semibold tracking-wider text-muted uppercase">{strProp(p.label)}</span>
        </div>
        <div className="truncate text-[20px] leading-tight font-bold tracking-[-0.02em] text-ink tabular-nums">{strProp(p.value)}</div>
        {detail && <div className="truncate text-xs text-ink-2" title={detail}>{detail}</div>}
      </div>
    );
  });

  const A2uiBadge = createComponentImplementation(apiOf('Badge'), ({ props }) => {
    const p = props as Record<string, unknown>;
    return <Badge tone={asBadgeTone(p.tone)}>{strProp(p.text)}</Badge>;
  });

  const A2uiCallout = createComponentImplementation(apiOf('Callout'), ({ props, buildChild }) => {
    const p = props as Record<string, unknown>;
    const style = CALLOUT_STYLES[asCalloutTone(p.tone)];
    const body = strProp(p.body);
    const childId = strProp(p.child);
    return (
      <div className={`flex flex-col gap-2 rounded-2xl border px-3.5 py-3 ${style.wrap}`}>
        <div className="flex items-start gap-2.5">
          <span className="mt-0.5"><SvgIcon path={style.path} className={style.icon} /></span>
          <div className="min-w-0 flex-1">
            <p className="m-0 text-[13px] font-semibold text-ink">{strProp(p.title)}</p>
            {body && <div className="mt-0.5 text-[13px] text-ink-2 [&_p]:m-0"><Markdown text={body} /></div>}
          </div>
        </div>
        {childId && <div className="pl-6">{buildChild(childId)}</div>}
      </div>
    );
  });

  const A2uiEventRow = createComponentImplementation(apiOf('EventRow'), ({ props, buildChild }) => {
    const p = props as Record<string, unknown>;
    const tone = asTone(p.tone);
    const location = strProp(p.location);
    const meta = strProp(p.meta);
    const note = strProp(p.note);
    const badge = strProp(p.badge);
    const childId = strProp(p.child);
    return (
      <article className="flex flex-col gap-2 rounded-[22px] border border-line bg-surface p-4 shadow-card sm:flex-row sm:items-start sm:gap-3.5">
        <div className="flex items-baseline justify-between gap-2 sm:w-28 sm:flex-none sm:flex-col sm:gap-0.5">
          <span className={`text-xs font-semibold tracking-tight ${tone === 'accent' ? 'text-accent-ink' : tone === 'warning' ? 'text-warning' : tone === 'danger' ? 'text-danger' : 'text-ink'}`}>
            {strProp(p.day)}
          </span>
          <span className="text-xs text-muted tabular-nums">{strProp(p.time)}</span>
        </div>
        <span aria-hidden="true" className={`hidden w-[3px] self-stretch rounded-full sm:block ${TONE_BG[tone]}`} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="m-0 text-sm font-semibold text-ink">{strProp(p.title)}</h3>
            {badge && <Badge tone={tone}>{badge}</Badge>}
          </div>
          {location && (
            <p className="m-0 flex items-center gap-1.5 text-xs text-ink-2">
              <SvgIcon path="M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10Zm0-8a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z" className="text-muted" />
              <span className="truncate">{location}</span>
            </p>
          )}
          {meta && <p className="m-0 text-xs text-muted">{meta}</p>}
          {note && <p className="m-0 mt-0.5 rounded-lg bg-soft px-2.5 py-1.5 text-xs text-ink-2">{note}</p>}
          {childId && <div className="mt-1">{buildChild(childId)}</div>}
        </div>
      </article>
    );
  });

  const A2uiEmailRow = createComponentImplementation(apiOf('EmailRow'), ({ props }) => (
    <EmailRowView props={props as Record<string, unknown>} />
  ));

  const A2uiDetails = createComponentImplementation(apiOf('Details'), ({ props, buildChild }) => {
    const p = props as Record<string, unknown>;
    const childId = strProp(p.child);
    return (
      <details open={Boolean(p.open)} className="group rounded-xl border border-line bg-soft/60 px-3.5 py-2.5">
        <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium text-ink-2 [&::-webkit-details-marker]:hidden">
          <span>{strProp(p.summary)}</span>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-muted transition group-open:rotate-180">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </summary>
        <div className="mt-2.5 border-t border-line pt-2.5">{childId ? buildChild(childId) : null}</div>
      </details>
    );
  });

  return [A2uiGrid, A2uiStatTile, A2uiBadge, A2uiCallout, A2uiEventRow, A2uiEmailRow, A2uiDetails];
}
