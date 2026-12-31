import { escapeTerm } from '@quack/sdk/query';
import { useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { listSessions, setSessionModel, startSession } from './api.ts';
import { AttachButton, Pending, useAttachments } from './Attach.tsx';
import { composerKeyDown } from './composer.ts';
import { errMsg } from './format.ts';
import { look, titleOf } from './kinds.ts';
import { DraftModelPicker, ModelPicker } from './ModelPicker.tsx';
import { Needs } from './Needs.tsx';
import { composeDraft, usePaste } from './paste.ts';
import { PasteTray } from './PasteTray.tsx';
import { Pond } from './Pond.tsx';
import { age, group, pendingInput, type Row } from './sessions.ts';
import { IconTile } from './ui/index.ts';
import { appendTranscript, useVoiceInput, VoiceButton, VoiceNotice } from './VoiceInput.tsx';
import { Waiting } from './Waiting.tsx';

const HOME_AGENT = 'quack';
export const HOME_KEY = 'home:main';

function Ask({ failed, hasHome }: { failed: boolean; hasHome: boolean }) {
  const [input, setInput] = useState('');
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const attach = useAttachments();
  const paste = usePaste();
  const voice = useVoiceInput((text) => {
    setInput((prev) => appendTranscript(prev, text));
    inputRef.current?.focus();
  });
  const [error, setError] = useState('');
  const sending = useRef(false);
  const draft = composeDraft(input, paste.links, paste.blocks);

  const start = async () => {
    let text = draft;
    const draftModel = !hasHome && pickedModel ? pickedModel : undefined;
    try {
      if (!(await listSessions(`key:${escapeTerm(HOME_KEY)}`)).length) {
        if (!draft) return setError('Write a message to start the conversation.');
        await startSession(HOME_KEY, HOME_AGENT, draft, draftModel);
        text = '';
      } else if (draftModel) {
        await setSessionModel(HOME_KEY, draftModel);
      }
    } catch (err) {
      return setError(errMsg(err));
    }
    setError('');
    if (text || attach.images.length) pendingInput.set(HOME_KEY, { text, images: attach.images });
    location.hash = `#/s/${encodeURIComponent(HOME_KEY)}?agent=${HOME_AGENT}`;
  };

  const send = async (e: SubmitEvent) => {
    e.preventDefault();
    if (sending.current || (!draft && !attach.images.length)) return;
    sending.current = true;
    try { await start(); } finally { sending.current = false; }
  };

  return (
    <form onSubmit={send} {...attach.handlers} className="flex flex-col gap-2.5">
      <Pond still={failed}><label htmlFor="ask" className="wordmark text-2xl leading-tight">What do you need?</label></Pond>
      <div className="focus-ring flex flex-col gap-2.5 rounded-[22px] border border-line-strong bg-surface py-3 pr-3 pl-4 shadow-float transition">
        <PasteTray paste={paste} />
        <textarea
          ref={inputRef}
          id="ask" value={input} onChange={(e) => setInput(e.target.value)}
          onPaste={(e) => { paste.handlePaste(e, input, setInput); }}
          onKeyDown={(e) => { if (!paste.handleKeyDown(e)) composerKeyDown(e, setInput); }}
          placeholder="Ask about anything running, or start something new"
          className="field-grow min-h-[3lh] max-h-[10lh] resize-none bg-transparent text-[15.5px] leading-relaxed outline-none placeholder:text-muted"
        />
        <Pending attach={attach} />
        <VoiceNotice voice={voice} />
        {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            <AttachButton attach={attach} />
            {hasHome ? <ModelPicker sessionKey={HOME_KEY} /> : <DraftModelPicker value={pickedModel} onChange={setPickedModel} />}
          </div>
          <div className="flex flex-none items-center gap-1">
            <VoiceButton voice={voice} />
            <button type="submit" disabled={!draft && !attach.images.length} aria-label="Send" className="grid size-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink hover:bg-ink-2 disabled:cursor-not-allowed disabled:opacity-50">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" /></svg>
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}

function SessionCardLink({ href, title, heading, subtitle, ts, now, leading }: {
  href: string; title?: string; heading: string; subtitle?: ReactNode; ts: string; now: number; leading: ReactNode;
}) {
  return (
    <a href={href} title={title} className="focus-ring flex min-h-14 items-center gap-3 rounded-[22px] border border-line bg-surface px-4 py-3 text-ink no-underline shadow-card transition hover:bg-soft">
      {leading}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[14.5px] font-semibold">{heading}</span>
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
  const homeLook = homeRow && look(homeRow);
  return (
    <div className="mx-auto flex w-full max-w-[640px] flex-col gap-5 px-4 py-6 lg:py-12">
      <Ask failed={g.needs.some((r) => r.failures.length > 0)} hasHome={Boolean(homeRow)} />
      {homeRow && homeLook && (
        <SessionCardLink
          href={`#/s/${encodeURIComponent(HOME_KEY)}`} heading="Home conversation"
          subtitle={homeLook.wait ? <Waiting w={homeLook.wait} /> : homeLook.line}
          ts={homeRow.lastActivity ?? homeRow.createdAt} now={now}
          leading={(
            <IconTile tone={homeRow.state === 'running' ? 'accent' : 'neutral'} aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
            </IconTile>
          )}
        />
      )}
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
      <Needs rows={rows ?? []} now={now} reload={reload} />
      {g.running.length > 0 && (
        <section aria-label="Running" className="flex flex-col gap-2 lg:hidden">
          <div className="flex items-baseline justify-between">
            <h2 className="m-0 flex items-baseline gap-1.5 font-sans text-xs font-semibold tracking-[.06em] text-muted uppercase">
              <span>Running</span>{' '}<span className="font-normal tabular-nums">{g.running.length}</span>
            </h2>
            <a href="#/sessions" className="grid min-h-11 place-items-center text-[13.5px] text-link no-underline">All sessions</a>
          </div>
          {g.running.map((r) => {
            const l = look(r);
            return (
              <SessionCardLink
                key={r.key} href={`#/s/${encodeURIComponent(r.key)}`} title={l.label} heading={titleOf(r)}
                subtitle={l.wait ? <Waiting w={l.wait} /> : (l.line || l.label)} ts={r.createdAt} now={now}
                leading={<span aria-hidden="true" className={`size-2 flex-none rounded-full ${r.waiting ? 'bg-line-strong' : 'bg-accent-ink'}`} />}
              />
            );
          })}
        </section>
      )}
    </div>
  );
}
