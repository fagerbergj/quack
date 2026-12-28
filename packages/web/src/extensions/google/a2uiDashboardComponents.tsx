import { createComponentImplementation, type ReactCatalogComponent } from '@a2ui/react';
import type { CatalogApi } from '@a2ui/web_core';
import { useContext, useState, type ReactNode } from 'react';
import { ConfirmDialog } from '../../Dialog.tsx';
import { errMsg } from '../../format.ts';
import { Markdown } from '../../Markdown.tsx';
import {
  ActionMenu, Alert, Badge, Button, Card, DisclosureCard, IconTile, MenuDivider, MenuItem, StatusMark,
  type BadgeTone,
} from '../../ui/index.ts';
import { A2uiActionContext } from './a2uiActions.ts';

type Tone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger';
type CalloutTone = 'info' | 'success' | 'warning' | 'danger';
type EmailAction = 'archive' | 'mark_read' | 'trash';
type TriageState = 'idle' | 'archived' | 'read' | 'trashed';

const TONE_BG: Record<Tone, string> = {
  neutral: 'bg-line-strong', accent: 'bg-accent', info: 'bg-info', success: 'bg-success', warning: 'bg-warning', danger: 'bg-danger',
};
const EVENT_DAY_CLS: Partial<Record<Tone, string>> = { accent: 'text-accent-ink', warning: 'text-warning', danger: 'text-danger' };
const GRID_COLS: Record<number, string> = { 2: 'grid-cols-1 sm:grid-cols-2', 3: 'grid-cols-1 sm:grid-cols-3', 4: 'grid-cols-2 sm:grid-cols-4' };
const CALLOUT_CLAMP_CHARS = 160;

const strProp = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const asTone = (v: unknown): Tone => (v === 'accent' || v === 'info' || v === 'success' || v === 'warning' || v === 'danger' ? v : 'neutral');
const asBadgeTone = (v: unknown): BadgeTone => (v === 'merged' ? 'merged' : asTone(v));
const asCalloutTone = (v: unknown): CalloutTone => (v === 'success' || v === 'warning' || v === 'danger' ? v : 'info');
const allowedEmailActions = (raw: unknown): EmailAction[] =>
  Array.isArray(raw) ? raw.filter((a): a is EmailAction => a === 'archive' || a === 'mark_read' || a === 'trash') : ['archive', 'mark_read', 'trash'];
const isLongCalloutBody = (body: string) =>
  body.length > CALLOUT_CLAMP_CHARS || body.includes('\n') || /[.!?]\s+\S/.test(body);

function initialsOf(sender: string): string {
  const parts = sender.replace(/<[^>]*>/g, '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return parts.length === 1 ? parts[0]!.slice(0, 2).toUpperCase() : `${parts[0]![0] ?? ''}${parts.at(-1)?.[0] ?? ''}`.toUpperCase();
}

const SvgIcon = ({ path, className = 'text-ink-2' }: { path: string; className?: string }) => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-none ${className}`}>
    <path d={path} />
  </svg>
);

type RenderChildren = (children: unknown, buildChild: (id: string, basePath?: string) => ReactNode) => ReactNode;

function CalloutView({ title, body, tone, child }: { title: string; body: string; tone: CalloutTone; child: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const long = isLongCalloutBody(body);
  return (
    <div className="flex flex-col gap-1.5 rounded-2xl border border-line bg-soft px-3.5 py-2.5">
      <div className="flex items-start gap-2.5">
        <span aria-hidden="true" className={`mt-1.5 h-2 w-2 flex-none rounded-full ${TONE_BG[tone]}`} />
        <div className="flex min-w-0 flex-1 flex-col">
          <p className="m-0 text-[13px] font-semibold text-ink">{title}</p>
          {body && (
            <div className={`mt-0.5 text-xs leading-snug text-ink-2 [&_p]:m-0 ${long && !expanded ? 'line-clamp-2' : ''}`}>
              <Markdown text={body} />
            </div>
          )}
          {long && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="focus-ring mt-1 cursor-pointer self-start border-0 bg-transparent p-0 text-xs font-semibold text-link hover:underline"
            >
              {expanded ? 'Less' : 'More'}
            </button>
          )}
        </div>
      </div>
      {child && <div className="pl-4.5">{child}</div>}
    </div>
  );
}

function EmailTriageMenu({ label, allowed, triage, busy, onArchive, onMarkRead, onRequestTrash }: {
  label: string; allowed: EmailAction[]; triage: TriageState; busy: string | null;
  onArchive: () => void; onMarkRead: () => void; onRequestTrash: () => void;
}) {
  const canArchive = allowed.includes('archive');
  const canMarkRead = allowed.includes('mark_read') && triage !== 'read';
  const canTrash = allowed.includes('trash');
  if (!canArchive && !canMarkRead && !canTrash) return null;
  return (
    <ActionMenu label={label}>
      {canArchive && <MenuItem disabled={busy !== null} onSelect={onArchive}>{busy === 'archive' ? 'Archiving…' : 'Archive'}</MenuItem>}
      {canMarkRead && <MenuItem disabled={busy !== null} onSelect={onMarkRead}>{busy === 'read' ? 'Marking…' : 'Mark read'}</MenuItem>}
      {canTrash && (canArchive || canMarkRead) && <MenuDivider />}
      {canTrash && <MenuItem tone="danger" disabled={busy !== null} onSelect={onRequestTrash}>Trash</MenuItem>}
    </ActionMenu>
  );
}

function EmailRowCollapsed({ sender, subject, triage }: { sender: string; subject: string; triage: 'archived' | 'trashed' }) {
  const label = triage === 'archived' ? 'Archived' : 'Trashed';
  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-soft/70 px-3.5 py-2.5 text-xs text-ink-2">
      <span className="min-w-0 truncate line-through"><strong className="font-medium text-ink">{sender}</strong> — {subject}</span>
      <span className="flex flex-none items-center gap-1.5 text-muted">
        <StatusMark mark="ok" label={label} />
        <span>{label}</span>
      </span>
    </div>
  );
}

function EmailRowMeta({ time, account }: { time: string; account: string }) {
  if (time) return <span title={account || undefined} className="text-[11px] text-muted tabular-nums">{time}</span>;
  if (account) return <span className="hidden max-w-36 truncate text-[11px] text-muted sm:inline" title={account}>{account}</span>;
  return null;
}

function EmailTrashDialog({ sender, subject, busy, error, onCancel, onConfirm }: {
  sender: string; subject: string; busy: boolean; error: string; onCancel: () => void; onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      title="Move email to Trash?"
      message={(
        <div className="flex flex-col gap-2">
          <p className="m-0 leading-relaxed">
            {subject ? `"${subject}" from ${sender} will be moved to Trash.` : `This message from ${sender} will be moved to Trash.`}
          </p>
          {error && <Alert tone="danger" className="py-1.5 text-xs">{error}</Alert>}
        </div>
      )}
      confirmLabel={busy ? 'Trashing…' : 'Confirm trash'}
      danger
      busy={busy}
      onCancel={() => { if (!busy) onCancel(); }}
      onConfirm={onConfirm}
    />
  );
}

function parseEmailProps(props: Record<string, unknown>) {
  return {
    sender: strProp(props.sender) || 'Unknown sender',
    subject: strProp(props.subject),
    summary: strProp(props.summary),
    account: strProp(props.account),
    threadId: strProp(props.threadId),
    badge: strProp(props.badge),
    tone: asTone(props.tone),
    replyPrompt: strProp(props.replyPrompt),
    replyLabel: strProp(props.replyLabel) || 'Draft reply',
  };
}

function EmailRowView({ props }: { props: Record<string, unknown> }) {
  const dispatch = useContext(A2uiActionContext);
  const [triage, setTriage] = useState<TriageState>('idle');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [sentReply, setSentReply] = useState(false);
  const [err, setErr] = useState('');
  const { sender, subject, summary, account, threadId, badge, tone, replyPrompt, replyLabel } = parseEmailProps(props);

  const run = async (key: string, actionName: string, ctx: Record<string, unknown>, nextState?: TriageState) => {
    setErr('');
    setBusy(key);
    try {
      await dispatch(actionName, ctx, { inlineError: true });
      if (nextState) setTriage(nextState);
      if (key === 'reply') setSentReply(true);
      setConfirmTrash(false);
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(null); }
  };

  if (triage === 'archived' || triage === 'trashed') {
    return <EmailRowCollapsed sender={sender} subject={subject} triage={triage} />;
  }

  return (
    <Card as="article" className={`flex flex-col gap-2 transition ${triage === 'read' ? 'opacity-75' : ''}`}>
      <div className="flex items-start gap-3">
        <IconTile tone={tone} className="text-[11px] font-semibold tracking-tight">{initialsOf(sender)}</IconTile>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold text-ink">{sender}</span>
            {badge && <Badge tone={tone}>{badge}</Badge>}
            {triage === 'read' && <StatusMark mark="ok" label="Read" />}
          </div>
          <p className="m-0 mt-0.5 text-sm font-medium text-ink">{subject}</p>
          {summary && <p className="m-0 mt-1 text-[13px] leading-snug text-ink-2">{summary}</p>}
        </div>
        <div className="flex flex-none items-center gap-1">
          <EmailRowMeta time={strProp(props.time)} account={account} />
          <EmailTriageMenu
            label={`Actions for ${subject || sender}`}
            allowed={allowedEmailActions(props.actions)}
            triage={triage}
            busy={busy}
            onArchive={() => void run('archive', 'gmail_archive', { account, threadId }, 'archived')}
            onMarkRead={() => void run('read', 'gmail_mark_read', { account, threadId }, 'read')}
            onRequestTrash={() => { setErr(''); setConfirmTrash(true); }}
          />
        </div>
      </div>
      {replyPrompt && (
        <div className="flex items-center">
          <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void run('reply', 'ask_quack', { prompt: replyPrompt })}>
            {busy === 'reply' ? 'Sending…' : sentReply ? 'Sent to Home' : replyLabel}
          </Button>
        </div>
      )}
      {err && !confirmTrash && <Alert tone="danger" className="py-1.5 text-xs">{err}</Alert>}
      {confirmTrash && (
        <EmailTrashDialog
          sender={sender}
          subject={subject}
          busy={busy === 'trash'}
          error={err}
          onCancel={() => { setErr(''); setConfirmTrash(false); }}
          onConfirm={() => void run('trash', 'gmail_trash', { account, threadId }, 'trashed')}
        />
      )}
    </Card>
  );
}

/** Creates React implementations for Quack's custom A2UI dashboard components bound to `schemaCatalog`. */
export function buildQuackDashboardComponents(schemaCatalog: CatalogApi, renderChildren: RenderChildren): ReactCatalogComponent[] {
  const apiOf = (name: string) => {
    const api = schemaCatalog.components.get(name);
    if (!api) throw new Error(`Missing A2UI schema for ${name}`);
    return api;
  };

  return [
    createComponentImplementation(apiOf('Grid'), ({ props, buildChild }) => {
      const p = props as Record<string, unknown>;
      const cols = typeof p.columns === 'number' && GRID_COLS[p.columns] ? GRID_COLS[p.columns] : GRID_COLS[2];
      return <div className={`grid min-w-0 gap-2.5 ${cols}`}>{renderChildren(p.children, buildChild)}</div>;
    }),
    createComponentImplementation(apiOf('StatTile'), ({ props }) => {
      const p = props as Record<string, unknown>;
      const detail = strProp(p.detail);
      return (
        <Card padding="none" className="flex min-w-0 flex-col gap-0.5 px-4 py-3">
          <div className="flex items-center gap-1.5">
            <span aria-hidden="true" className={`h-1.5 w-1.5 flex-none rounded-full ${TONE_BG[asTone(p.tone)]}`} />
            <span className="truncate text-[11px] font-semibold tracking-wider text-muted uppercase">{strProp(p.label)}</span>
          </div>
          <div className="truncate text-[20px] leading-tight font-bold tracking-[-0.02em] text-ink tabular-nums">{strProp(p.value)}</div>
          {detail && <div className="truncate text-xs text-ink-2" title={detail}>{detail}</div>}
        </Card>
      );
    }),
    createComponentImplementation(apiOf('Badge'), ({ props }) => {
      const p = props as Record<string, unknown>;
      return <Badge tone={asBadgeTone(p.tone)}>{strProp(p.text)}</Badge>;
    }),
    createComponentImplementation(apiOf('Callout'), ({ props, buildChild }) => {
      const p = props as Record<string, unknown>;
      const childId = strProp(p.child);
      return (
        <CalloutView
          title={strProp(p.title)}
          body={strProp(p.body)}
          tone={asCalloutTone(p.tone)}
          child={childId ? buildChild(childId) : null}
        />
      );
    }),
    createComponentImplementation(apiOf('EventRow'), ({ props, buildChild }) => {
      const p = props as Record<string, unknown>;
      const tone = asTone(p.tone);
      const location = strProp(p.location);
      const meta = strProp(p.meta);
      const note = strProp(p.note);
      const badge = strProp(p.badge);
      const childId = strProp(p.child);
      return (
        <Card as="article" className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3.5">
          <div className="flex items-baseline justify-between gap-2 sm:w-28 sm:flex-none sm:flex-col sm:gap-0.5">
            <span className={`text-xs font-semibold tracking-tight ${EVENT_DAY_CLS[tone] ?? 'text-ink'}`}>{strProp(p.day)}</span>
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
            {note && <p className="m-0 text-xs text-ink-2">{note}</p>}
            {childId && <div className="mt-1">{buildChild(childId)}</div>}
          </div>
        </Card>
      );
    }),
    createComponentImplementation(apiOf('EmailRow'), ({ props }) => <EmailRowView props={props as Record<string, unknown>} />),
    createComponentImplementation(apiOf('Details'), ({ props, buildChild }) => {
      const p = props as Record<string, unknown>;
      const childId = strProp(p.child);
      return (
        <DisclosureCard title={strProp(p.summary)} defaultOpen={Boolean(p.open)}>
          {childId ? buildChild(childId) : null}
        </DisclosureCard>
      );
    }),
  ];
}
