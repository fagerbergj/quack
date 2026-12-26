import { Waiting } from './Waiting.tsx';
import { escapeTerm } from '@quack/sdk/query';
import { useRef, useState, type SubmitEvent } from 'react';
import { listSessions, setSessionModel, startSession } from './api.ts';
import { AttachButton, Pending, useAttachments } from './Attach.tsx';
import { look, titleOf } from './kinds.ts';
import { DraftModelPicker, ModelPicker } from './ModelPicker.tsx';
import { Pond } from './Pond.tsx';
import { Needs } from './Needs.tsx';
import { age, group, pendingInput, type Row } from './sessions.ts';
import { composerKeyDown } from './composer.ts';
import { composeDraft, usePaste } from './paste.ts';
import { PasteTray } from './PasteTray.tsx';
import { IconTile } from './ui/index.ts';

const HOME_AGENT = 'quack';
// The one standing conversation; every Home send lands in it.
export const HOME_KEY = 'home:main';

// The text waits for the session's socket to open.
function Ask({ failed, hasHome }: { failed: boolean; hasHome: boolean }) {
  const [input, setInput] = useState('');
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  const attach = useAttachments();
  const paste = usePaste();
  const [error, setError] = useState('');
  // A ref, not state: a second submit can land before a re-render, and two first sends would each create a run.
  const sending = useRef(false);
  const draft = composeDraft(input, paste.links, paste.blocks);
  const send = async (e: SubmitEvent) => {
    e.preventDefault();
    if (sending.current || (!draft && !attach.images.length)) return;
    sending.current = true;
    try {
      await start();
    } finally {
      sending.current = false;
    }
  };
  const start = async () => {
    let text = draft;
    const draftModel = !hasHome && pickedModel ? pickedModel : undefined;
    try {
      if (!(await listSessions(`key:${escapeTerm(HOME_KEY)}`)).length) {
        // The distributor refuses a socket for an unknown key, so the first message creates the session; its images follow over the socket.
        if (!draft) return setError('Write a message to start the conversation.');
        await startSession(HOME_KEY, HOME_AGENT, draft, draftModel);
        text = '';
      } else if (draftModel) {
        await setSessionModel(HOME_KEY, draftModel);
      }
    } catch (err) {
      return setError(err instanceof Error ? err.message : String(err));
    }
    setError('');
    if (text || attach.images.length) pendingInput.set(HOME_KEY, { text, images: attach.images });
    location.hash = `#/s/${encodeURIComponent(HOME_KEY)}?agent=${HOME_AGENT}`;
  };
  return (
    <form onSubmit={send} {...attach.handlers} className="flex flex-col gap-2.5">
      <Pond still={failed}>
        <label htmlFor="ask" className="wordmark text-2xl leading-tight">What do you need?</label>
      </Pond>
      <div className="focus-ring flex flex-col gap-2.5 rounded-[22px] border border-line-strong bg-surface py-3 pr-3 pl-4 shadow-float transition">
        <PasteTray paste={paste} />
        <textarea
          id="ask"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onPaste={(e) => { paste.handlePaste(e, input, setInput); }}
          onKeyDown={(e) => { if (!paste.handleKeyDown(e)) composerKeyDown(e, setInput); }}
          placeholder="Ask about anything running, or start something new"
          className="field-grow min-h-[3lh] max-h-[10lh] resize-none bg-transparent text-[15.5px] leading-relaxed outline-none placeholder:text-muted"
        />
        <Pending attach={attach} />
        {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            <AttachButton attach={attach} />
            {hasHome ? <ModelPicker sessionKey={HOME_KEY} /> : <DraftModelPicker value={pickedModel} onChange={setPickedModel} />}
          </div>
          <button type="submit" disabled={!draft && !attach.images.length} aria-label="Send" className="grid size-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink hover:bg-ink-2 disabled:cursor-not-allowed disabled:opacity-50">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" /></svg>
          </button>
        </div>
      </div>
    </form>
  );
}

function SessionLink({ r, now }: { r: Row; now: number }) {
  const l = look(r);
  const subtitle = l.wait ? <Waiting w={l.wait} /> : (l.line || l.label);
  return (
    <a href={`#/s/${encodeURIComponent(r.key)}`} title={l.label} className="flex min-h-11 items-center gap-3 rounded-[22px] border border-line bg-surface px-4 py-3 text-ink no-underline shadow-card hover:bg-soft">
      <span aria-hidden="true" className={`size-2 flex-none rounded-full ${r.waiting ? 'bg-line-strong' : 'bg-accent-ink'}`} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[14.5px] font-semibold">{titleOf(r)}</span>
        {subtitle && <span className="truncate text-[12.5px] text-muted">{subtitle}</span>}
      </span>
      <time dateTime={r.createdAt} className="flex-none whitespace-nowrap text-xs tabular-nums text-muted">{age(r.createdAt, now)}</time>
      <span aria-hidden="true" className="text-muted">›</span>
    </a>
  );
}

function Running({ rows, now }: { rows: Row[]; now: number }) {
  if (!rows.length) return null;
  return (
    <section aria-label="Running" className="flex flex-col gap-2 lg:hidden">
      <div className="flex items-baseline justify-between">
        <h2 className="m-0 flex items-baseline gap-1.5 font-sans text-xs font-semibold tracking-[.06em] text-muted uppercase">
          <span>Running</span>{' '}<span className="font-normal tabular-nums">{rows.length}</span>
        </h2>
        <a href="#/sessions" className="grid min-h-11 place-items-center text-[13.5px] text-link no-underline">All sessions</a>
      </div>
      {rows.map((r) => <SessionLink key={r.key} r={r} now={now} />)}
    </section>
  );
}

function HomeConversationCard({ row, now }: { row: Row; now: number }) {
  const l = look(row);
  const subtitle = l.wait ? <Waiting w={l.wait} /> : l.line;
  const ts = row.lastActivity ?? row.createdAt;
  return (
    <a
      href={`#/s/${encodeURIComponent(HOME_KEY)}`}
      className="focus-ring flex min-h-14 items-center gap-3 rounded-[22px] border border-line bg-surface px-4 py-3 text-ink no-underline shadow-card transition hover:bg-soft"
    >
      <IconTile tone={row.state === 'running' ? 'accent' : 'neutral'} aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </IconTile>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[14.5px] font-semibold">Home conversation</span>
        {subtitle && <span className="truncate text-[12.5px] text-muted">{subtitle}</span>}
      </span>
      <time dateTime={ts} className="flex-none whitespace-nowrap text-xs tabular-nums text-muted">{age(ts, now)}</time>
      <span aria-hidden="true" className="text-muted">›</span>
    </a>
  );
}

export function Home({ rows, error, now, reload }: { rows: Row[] | undefined; error: string; now: number; reload: () => void }) {
  const g = group(rows ?? []);
  const homeRow = rows?.find((r) => r.key === HOME_KEY);
  return (
    <div className="mx-auto flex w-full max-w-[640px] flex-col gap-5 px-4 py-6 lg:py-12">
      <Ask failed={g.needs.some((r) => r.failures.length > 0)} hasHome={Boolean(homeRow)} />
      {homeRow && <HomeConversationCard row={homeRow} now={now} />}
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
      <Needs rows={rows ?? []} now={now} reload={reload} />
      <Running rows={g.running} now={now} />
    </div>
  );
}
