import { createContext, useContext, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { decideApproval, type Approval } from '../../api.ts';
import { errMsg, plural } from '../../format.ts';
import { ActionMenu, Badge, Button, Card, IconButton, MenuItem, StatusMark, StatusStrip, Textarea, TriStateCheckbox, type Mark } from '../../ui/index.ts';
import { useMedia } from '../../useDesktop.ts';
import { useLoad } from '../../useLoad.ts';
import {
  anchorKey, AppError, createComment, deleteComment, editComment, getReview, isMe,
  listComments, prepareReview, readReason, releaseReview, resolveComment, whoName,
  type Anchor, type Comment, type Principal, type Review,
} from './comments.ts';
import { Sheet } from './Sheet.tsx';

/** A place a person can comment on, as the page names it: `tag` says which part of the page, `text` what it says there. */
export type Target = { anchor: Anchor; tag: string; name: string; text?: string };

type Open = { kind: 'new'; target: Target } | { kind: 'thread'; target: Target } | { kind: 'review' } | { kind: 'all' } | { kind: 'stranded' };
type Ctx = {
  pending?: { artifact: number; name: string; proposal: Approval };
  canComment: boolean;
  byKey: Map<string, Comment[]>; all: Comment[]; drafts: Comment[]; caller?: Principal;
  stranded: Comment[]; newest: number;
  open: (o: Open) => void; reload: () => void; versionName: (artifact: number) => string;
};

const NONE: Ctx = { canComment: false, byKey: new Map(), all: [], drafts: [], stranded: [], newest: 0, open: () => {}, reload: () => {}, versionName: (n) => `#${n}` };
const CommentsContext = createContext<Ctx>(NONE);
export const useComments = () => useContext(CommentsContext);

const EMPTY: { comments: Comment[]; caller?: Principal } = { comments: [] };
const BUBBLE = 'M5 5h14v10H10l-4 4v-4H5z';
const MAX_BODY = 1000;
const MAX_PER_REVIEW = 20;
const SEGMENT_SKIP = new Set(['properties', 'items', 'content', 'application/json', 'schema', 'components', 'schemas', '$defs']);
const STATE_LABEL: Record<Comment['state'], string> = {
  draft: 'Draft', sent: 'Sent', answered: 'Answered', addressed: 'Addressed', resolved: 'Resolved',
};
const STATE_MARK: Record<Comment['state'], Mark> = {
  draft: 'draft', sent: 'need', answered: 'need', addressed: 'ok', resolved: 'ok',
};
const bubble = <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true"><path d={BUBBLE} /></svg>;

const time = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const errorOf = (e: unknown, name: string) => (e instanceof AppError && e.status === 409 ? `${name} is no longer up for approval, so it takes no comments: ${e.message}` : errMsg(e));
const strandedWhy = (c: Comment, newest: number, name: string) => `Draft on ${name} — ${c.artifact < newest ? 'it was replaced' : 'it is no longer up for approval'}, so this can't be sent`;

/** The comments on one contract and the sheets that make, send and read them; `deps` reload them as the session moves. */
export function CommentsProvider({ sessionKey, pending, newest, viewing, versionName, decided, deps, children }: {
  sessionKey: string; pending?: Ctx['pending']; newest: number; viewing: number; versionName: Ctx['versionName'];
  decided: (id: string) => void; deps: unknown[]; children: ReactNode;
}) {
  const { data, reload } = useLoad(() => listComments(sessionKey).catch(() => EMPTY), [sessionKey, ...deps], EMPTY);
  const [shown, open] = useState<Open>();
  const value = useMemo<Ctx>(() => {
    const byKey = Map.groupBy(data.comments, (c) => anchorKey(c.anchor));
    const mine = data.comments.filter((c) => c.state === 'draft' && isMe(c.author, data.caller));
    return {
      pending, canComment: !!pending && viewing === pending.artifact, byKey, all: data.comments,
      drafts: mine.filter((c) => c.artifact === pending?.artifact),
      stranded: mine.filter((c) => c.artifact !== pending?.artifact),
      newest, caller: data.caller, open, reload, versionName,
    };
  }, [data, pending, viewing, newest, versionName, reload]);
  const close = () => open(undefined);
  return (
    <CommentsContext value={value}>
      {children}
      {shown?.kind === 'new' && value.canComment && <NewComment sessionKey={sessionKey} target={shown.target} onClose={close} />}
      {shown?.kind === 'thread' && <Thread sessionKey={sessionKey} title={`Comments on ${shown.target.name}`} comments={value.byKey.get(anchorKey(shown.target.anchor)) ?? []} onClose={close} />}
      {shown?.kind === 'stranded' && <Thread sessionKey={sessionKey} title="Drafts that can't be sent" comments={value.stranded} onClose={close} />}
      {shown?.kind === 'all' && <Thread sessionKey={sessionKey} title="Review comments" comments={value.all.filter((c) => c.state !== 'draft')} onClose={close} />}
      {shown?.kind === 'review' && pending && <ReviewSheet sessionKey={sessionKey} decided={decided} onClose={close} />}
    </CommentsContext>
  );
}

/** A small filled speech bubble, the mark a commented element carries. */
export const CommentGlyph = () => <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={BUBBLE} /></svg>;
/** The comments on a declaration or anything under it, as a diagram box counts them. */
export const commentsUnder = (all: Comment[], ptr: string) => all.filter((c) => c.anchor.on === 'document' && (c.anchor.ptr === ptr || c.anchor.ptr.startsWith(`${ptr}/`)));

function RowCommentMenu({ target }: { target: Target }) {
  const { open } = useComments();
  const wrapRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={wrapRef} className="-my-2 flex-none">
      <ActionMenu label={`More for ${target.name}`}>
        <MenuItem
          className="gap-2"
          onSelect={() => {
            wrapRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.focus();
            open({ kind: 'new', target });
          }}
        >
          {bubble}Comment
        </MenuItem>
      </ActionMenu>
    </div>
  );
}

/** An element's comment marker and, while a version waits on the person, its Comment action. */
export function CommentButton({ target }: { target: Target }) {
  const { canComment, byKey, open } = useComments();
  const touch = useMedia('(pointer: coarse)');
  const n = byKey.get(anchorKey(target.anchor))?.length ?? 0;
  const action = canComment && (touch ? <RowCommentMenu target={target} /> : (
    <IconButton
      label={`Comment on ${target.name}`}
      title="Comment"
      onClick={() => open({ kind: 'new', target })}
      className="opacity-0 group-hover/c:opacity-100 group-focus-within/c:opacity-100 focus:opacity-100"
    >
      {bubble}
    </IconButton>
  ));
  if (!n && !action) return null;
  return (
    <span className="-my-2 ml-1 inline-flex flex-none items-center align-middle">
      {n > 0 && (
        <button type="button" aria-label={`${plural(n, 'comment')} on ${target.name}`} onClick={() => open({ kind: 'thread', target })} className="focus-ring -my-2 inline-flex min-h-11 min-w-11 flex-none cursor-pointer items-center justify-center gap-1 rounded-full border-0 bg-transparent px-1 text-[12px] font-semibold text-link hover:bg-soft">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={BUBBLE} /></svg>{n}
        </button>
      )}
      {action}
    </span>
  );
}

/** The diagram strip's own Comment button, always shown: the strip is what a tap on a box opens. */
export function StripComment({ target }: { target: Target }) {
  const { canComment, byKey, open } = useComments();
  const n = byKey.get(anchorKey(target.anchor))?.length ?? 0;
  return (
    <>
      {canComment && <Button onClick={() => open({ kind: 'new', target })}>{bubble}Comment</Button>}
      {n > 0 && <Button onClick={() => open({ kind: 'thread', target })}>{plural(n, 'comment')}</Button>}
    </>
  );
}

function NewComment({ sessionKey, target, onClose }: { sessionKey: string; target: Target; onClose: () => void }) {
  const { pending, reload } = useComments();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const form = useId();
  const add = async () => {
    setBusy(true);
    setError('');
    try {
      await createComment(sessionKey, pending!.artifact, target.anchor, body.trim());
      reload();
      onClose();
    } catch (e) { setError(errorOf(e, pending!.name)); } finally { setBusy(false); }
  };
  const chars = Array.from(body).length;
  const long = chars > MAX_BODY;
  const actions = (
    <>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button type="submit" form={form} variant="primary" disabled={busy || !body.trim() || long}>{busy ? 'Adding…' : 'Add to review'}</Button>
    </>
  );
  return (
    <Sheet title="Comment" onClose={onClose} actions={actions}>
      <div className="flex gap-3 rounded-xl bg-soft/60 p-3">
        <Badge shape="tag" tone="neutral" className="self-start">{target.tag}</Badge>
        <span className="flex min-w-0 flex-col gap-0.5 [overflow-wrap:anywhere]"><code className="font-mono text-[13px] font-semibold text-ink">{target.name}</code>{target.text && <span className="text-[13.5px] text-ink-2">{target.text}</span>}</span>
      </div>
      <form id={form} className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <Textarea label="Your comment" required data-autofocus value={body} onChange={(e) => setBody(e.target.value)} rows={4} aria-describedby={`${form}-note`} />
        {long && <p role="alert" className="m-0 text-[13px] text-danger">A comment is at most {MAX_BODY} characters; this one has {chars}.</p>}
        <p id={`${form}-note`} className="m-0 text-[13px] text-muted">Waits in your review of {pending!.name} until sent.</p>
        {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
      </form>
    </Sheet>
  );
}

/** How the page names an anchor where the element is not at hand: a route, a field path, a decision or an intent entry. */
export function anchorName(a: Anchor): { tag: string; name: string } {
  if (a.on === 'choice') return { tag: 'Decision', name: a.id };
  if (a.on === 'change') return { tag: 'Change', name: a.choice };
  if (a.on !== 'document') return { tag: a.on === 'guarantee' ? 'Guarantee' : 'Out of scope', name: a.id ?? a.text };
  const s = a.ptr.split('/').slice(1).map((x) => x.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (s[0] === 'paths' && s.length >= 3) return { tag: 'Spec', name: [`${s[2]!.toUpperCase()} ${s[1]}`, ...s.slice(3).filter((x) => !SEGMENT_SKIP.has(x))].join(' › ') };
  return { tag: 'Spec', name: s.filter((x) => !SEGMENT_SKIP.has(x)).join('.') || 'The whole document' };
}

function Draft({ sessionKey, c, held, checked, onToggle }: { sessionKey: string; c: Comment; held: boolean; checked?: boolean; onToggle?: () => void }) {
  const { reload } = useComments();
  const [editing, setEditing] = useState<string>();
  const [error, setError] = useState('');
  const { tag, name } = anchorName(c.anchor);
  const run = (p: Promise<unknown>) => void p.then(() => { setEditing(undefined); reload(); }, (e: unknown) => setError(errMsg(e)));
  return (
    <li className="flex flex-col gap-1.5 border-t border-line py-3 first:border-t-0">
      <div className="flex items-center gap-2">
        {onToggle && <TriStateCheckbox checked={Boolean(checked)} onChange={onToggle} label={`Include comment on ${name}`} />}
        <Badge shape="tag" tone="neutral">{tag}</Badge>
        <code className="min-w-0 flex-1 font-mono text-[13px] font-semibold [overflow-wrap:anywhere]">{name}</code>
        {!held && editing === undefined && (
          <>
            <Button size="sm" variant="ghost" aria-label={`Edit comment on ${name}`} onClick={() => setEditing(c.body)}>Edit</Button>
            <Button size="sm" variant="ghost" aria-label={`Remove comment on ${name}`} onClick={() => run(deleteComment(sessionKey, c.id))}>Remove</Button>
          </>
        )}
      </div>
      {editing === undefined ? <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{c.body}</p> : (
        <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); run(editComment(sessionKey, c.id, editing.trim())); }}>
          <Textarea aria-label={`Comment on ${name}`} data-autofocus value={editing} onChange={(e) => setEditing(e.target.value)} rows={3} />
          <span className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEditing(undefined)}>Cancel</Button>
            <Button type="submit" size="sm" variant="primary" disabled={!editing.trim()}>Save</Button>
          </span>
        </form>
      )}
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
    </li>
  );
}

function useSend(sessionKey: string, decided: (id: string) => void, onClose: () => void) {
  const { pending, reload } = useComments();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stuck, setStuck] = useState<{ review: Review; why: string }>();
  const reject = async (review: Review) => {
    try {
      if (!(await decideApproval(sessionKey, pending!.proposal.id, 'reject', review.reason))) return setError(`${pending!.name} was already decided, in another tab or by a message you sent, so your review was not sent; your comments are drafts again.`);
      decided(pending!.proposal.id);
      onClose();
    } catch (e) {
      const why = errMsg(e);
      if (why.startsWith('the request was withdrawn')) setError(`${pending!.name} was replaced before your review was sent, so it was not sent; your comments are drafts again. ${why}`);
      else setStuck({ review, why });
    }
  };
  const go = async (start: () => Promise<Review>) => {
    setBusy(true);
    setError('');
    setStuck(undefined);
    try { await reject(await start()); } catch (e) { setError(errMsg(e)); } finally { setBusy(false); reload(); }
  };
  return {
    busy, error, stuck,
    send: (ids: string[], note: string) => go(() => prepareReview(sessionKey, ids, note.trim() || undefined)),
    resend: (id: string) => go(() => getReview(sessionKey, id)),
    release: (id: string) => go(async () => { await releaseReview(sessionKey, id); throw new Error('Your review was released; its comments are drafts again.'); }),
  };
}

function ReviewActions({ held, busy, count, words, onClose, onRelease, onResend, onSend }: {
  held?: string; busy: boolean; count: number; words: string; onClose: () => void; onRelease: (id: string) => void; onResend: (id: string) => void; onSend: () => void;
}) {
  if (held) {
    return (
      <>
        <Button disabled={busy} onClick={() => onRelease(held)}>Release</Button>
        <Button variant="primary" disabled={busy} onClick={() => onResend(held)}>{busy ? 'Sending…' : 'Send again'}</Button>
      </>
    );
  }
  return (
    <>
      <Button variant="ghost" onClick={onClose}>Keep editing</Button>
      <Button variant="primary" disabled={busy || !count || count > MAX_PER_REVIEW} onClick={onSend}>{busy ? 'Sending…' : `Send ${words}`}</Button>
    </>
  );
}

function ReviewHeader({ held, stuckWhy, name, count, words }: { held?: string; stuckWhy?: string; name: string; count: number; words: string }) {
  if (held) {
    return (
      <StatusStrip
        tone="warning"
        message={`Your review is ready but was not sent${stuckWhy ? `: ${stuckWhy}` : ''}. Send it again, or release it to edit its comments.`}
        className="[&>span>span:last-child]:whitespace-normal"
      />
    );
  }
  return <p className="m-0 text-ink-2">{count ? `${words} on ${name}.` : 'No draft comments yet.'}</p>;
}

function ReviewSheet({ sessionKey, decided, onClose }: { sessionKey: string; decided: (id: string) => void; onClose: () => void }) {
  const { pending, drafts } = useComments();
  const [note, setNote] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set(drafts.slice(0, MAX_PER_REVIEW).map((c) => c.id)));
  const s = useSend(sessionKey, decided, onClose);
  const held = s.stuck?.review.id ?? drafts.find((c) => c.review)?.review;
  const n = drafts.length;
  const pick = !held && n > MAX_PER_REVIEW;
  const chosen = pick ? drafts.filter((c) => selected.has(c.id)).map((c) => c.id) : drafts.map((c) => c.id);
  const count = chosen.length;
  const words = plural(count, 'comment');
  const toggle = (id: string) => setSelected((prev) => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; });
  const actions = <ReviewActions held={held} busy={s.busy} count={count} words={words} onClose={onClose} onRelease={(id) => void s.release(id)} onResend={(id) => void s.resend(id)} onSend={() => void s.send(chosen, note)} />;
  return (
    <Sheet title={`Your review of ${pending!.name}`} onClose={onClose} actions={actions}>
      <ReviewHeader held={held} stuckWhy={s.stuck?.why} name={pending!.name} count={n} words={words} />
      {pick && <p role={count > MAX_PER_REVIEW ? 'alert' : undefined} className={`m-0 text-[13px] ${count > MAX_PER_REVIEW ? 'text-danger' : 'text-warning'}`}>A review sends at most {MAX_PER_REVIEW} comments; choose which to include ({count} of {n} selected).</p>}
      {n > 0 && <ul className="m-0 list-none p-0">{drafts.map((c) => <Draft key={c.id} sessionKey={sessionKey} c={c} held={!!held} checked={selected.has(c.id)} onToggle={pick ? () => toggle(c.id) : undefined} />)}</ul>}
      {!held && n > 0 && (
        <Textarea label="Overall note (optional)" value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Anything that is not about one part" />
      )}
      {s.error && <p role="alert" className="m-0 text-[13px] text-danger">{s.error}</p>}
    </Sheet>
  );
}

function Stranded({ sessionKey, c }: { sessionKey: string; c: Comment }) {
  const { pending, newest, versionName, reload } = useComments();
  const [error, setError] = useState('');
  const run = (p: Promise<unknown>) => void p.then(reload, (e: unknown) => setError(e instanceof AppError && e.status === 400 ? `What this draft is about is not in ${pending?.name}, so it stays on ${versionName(c.artifact)}. Remove it, or copy its text into a new comment.` : errMsg(e)));
  const move = async () => { await createComment(sessionKey, pending!.artifact, c.anchor, c.body); await deleteComment(sessionKey, c.id); };
  return (
    <>
      <p className="m-0 text-[13px] text-warning">{strandedWhy(c, newest, versionName(c.artifact))}</p>
      <span className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => run(deleteComment(sessionKey, c.id))}>Remove</Button>
        {pending && <Button size="sm" onClick={() => run(move())}>Move to {pending.name}</Button>}
      </span>
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
    </>
  );
}

function CommentRow({ sessionKey, c }: { sessionKey: string; c: Comment }) {
  const { caller, versionName, reload, stranded } = useComments();
  const [error, setError] = useState('');
  const { tag, name } = anchorName(c.anchor);
  const stateLabel = c.addressedIn ? `Addressed in ${versionName(c.addressedIn)}` : STATE_LABEL[c.state];
  const resolvable = isMe(c.author, caller) && (c.state === 'sent' || c.state === 'answered' || c.state === 'addressed');
  return (
    <li className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
      <div className="flex items-center gap-2">
        <StatusMark mark={STATE_MARK[c.state]} label={stateLabel} />
        <code className="min-w-0 flex-1 font-mono text-[13px] font-semibold [overflow-wrap:anywhere]">{name}</code>
        <span className="flex-none text-xs text-muted" title={`On ${versionName(c.artifact)}`}>{tag} {versionName(c.artifact)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className="font-medium text-ink-2">{stateLabel}</span>
        {c.outdated && <span className="font-medium text-warning">Outdated: {c.outdated.mark} in {versionName(c.outdated.in)}</span>}
        {c.state === 'resolved' && c.addressedIn && <span className="text-muted">Resolved</span>}
      </div>
      {c.outdated && <blockquote className="m-0 border-l-2 border-line pl-2 text-[13px] whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">On {versionName(c.artifact)}: {c.quote}</blockquote>}
      <div className="flex flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-2 text-[12.5px] text-muted"><strong className="font-semibold text-ink">{whoName(c.author, caller)}</strong><span className="tabular-nums">{time(c.createdAt)}</span></span>
        <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{c.body}</p>
      </div>
      {c.replies.map((r, i) => (
        <div key={i} className="flex flex-col gap-0.5 border-l-2 border-success pl-2">
          <span className="flex items-baseline justify-between gap-2 text-[12.5px] text-muted"><strong className="font-semibold text-ink">Agent</strong><span className="tabular-nums">{time(r.at)}</span></span>
          <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{r.text}</p>
        </div>
      ))}
      {stranded.includes(c) && <Stranded sessionKey={sessionKey} c={c} />}
      {resolvable && <Button size="sm" onClick={() => void resolveComment(sessionKey, c.id).then(reload, (e: unknown) => setError(errMsg(e)))} className="self-start">Resolve</Button>}
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
    </li>
  );
}

function Thread({ sessionKey, title, comments, onClose }: { sessionKey: string; title: string; comments: Comment[]; onClose: () => void }) {
  return (
    <Sheet title={title} onClose={onClose}>
      {comments.length ? <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">{comments.map((c) => <CommentRow key={c.id} sessionKey={sessionKey} c={c} />)}</ul> : <p className="m-0 text-muted">No comments here any more.</p>}
    </Sheet>
  );
}

/** The decision bar's line for drafts in hand: how many, and whether a review of them is ready but not sent. */
export function DraftsLine() {
  const { drafts } = useComments();
  if (!drafts.length) return null;
  return <p className="m-0 flex items-center gap-1.5 text-[13px] font-semibold text-warning">{bubble}{plural(drafts.length, 'draft comment')}{drafts.some((c) => c.review) ? ', ready but not sent' : ''}</p>;
}

/** The decision bar's notice for drafts that can no longer be sent, which opens them to remove or move; absent while there are none. */
export function StrandedLine() {
  const { stranded, newest, open } = useComments();
  const n = stranded.length;
  if (!n) return null;
  const where = stranded.every((c) => c.artifact < newest) ? 'a replaced version' : 'a version no longer up for approval';
  return <button type="button" onClick={() => open({ kind: 'stranded' })} className="min-h-11 cursor-pointer self-start border-0 bg-transparent p-0 text-left text-[13px] font-semibold text-link underline-offset-2 hover:underline focus-ring">{n} {n === 1 ? 'draft is' : 'drafts are'} on {where}</button>;
}

/** The More about list's row for the review comments already sent, which opens all their threads; absent while there are none. */
export function CommentsRow() {
  const { all, open } = useComments();
  const n = all.filter((c) => c.state !== 'draft').length;
  if (!n) return null;
  return (
    <li>
      <button type="button" onClick={() => open({ kind: 'all' })} className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 border-0 bg-transparent px-3 text-left text-[14px] text-ink hover:bg-soft focus-ring">
        <span className="min-w-0 flex-1">Review comments</span>
        <span className="rounded-full bg-soft px-2 text-[12px] font-semibold text-ink-2 tabular-nums">{n}</span>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" className="text-muted"><path d="M9 6l6 6-6 6" /></svg>
      </button>
    </li>
  );
}

/** A spec element's target by its pointer, named as the page names it anywhere else. */
export const docTarget = (ptr: string, text?: string, tag = 'Spec'): Target => ({ anchor: { on: 'document', ptr }, tag, name: anchorName({ on: 'document', ptr }).name, ...(text && { text }) });

/** A changes-requested record as a person reads it: the version, the reason's note and how many review comments went with it. */
export function ChangesAsked({ content }: { content: string }) {
  let record: { version?: number; note?: string } = {};
  try { record = JSON.parse(content) as typeof record; } catch { /* shows what it can */ }
  const r = readReason(record.note ?? '');
  return (
    <Card className="flex flex-col gap-2 text-sm leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
      <p className="m-0 font-semibold text-ink">Changes asked for v{record.version ?? '?'}</p>
      {r.note && <p className="m-0 whitespace-pre-wrap">{r.note}</p>}
      {r.comments !== undefined && <p className="m-0 flex items-center gap-1.5 text-muted">{bubble}{plural(r.comments, 'review comment')}</p>}
    </Card>
  );
}
