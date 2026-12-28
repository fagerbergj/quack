import { useState } from 'react';
import { answerQuestion, type Question, type Resolution } from './api.ts';
import { errMsg, useNow } from './format.ts';
import { Markdown } from './Markdown.tsx';
import { age, needId } from './sessions.ts';
import { Alert, Badge, Button, Card, Textarea } from './ui/index.ts';

const YOU_DECIDE = 'You decide';
const rowClass = 'focus-ring flex min-h-11 w-full cursor-pointer flex-col items-start justify-center gap-0.5 rounded-[10px] border border-line bg-surface px-3 py-2 text-left text-ink transition hover:border-line-strong hover:bg-soft disabled:cursor-default disabled:opacity-50';

function Headline({ text }: { text: string }) {
  return <>{text.split(/(`[^`]+`)/).map((p, i) => (p.length > 2 && p.startsWith('`') && p.endsWith('`') ? <code key={i} className="rounded bg-soft px-1 font-mono text-[0.92em]">{p.slice(1, -1)}</code> : p))}</>;
}

function Options({ d, busy, send }: { d: Question; busy: boolean; send: (a: Resolution) => void }) {
  const [mode, setMode] = useState<'' | 'note' | 'text'>('');
  const [value, setValue] = useState('');
  const pick = d.suggested ?? -1;
  const labels = pick > 0 && pick < d.options.length ? [d.options[pick]!, ...d.options.filter((_, i) => i !== pick)] : d.options;
  const note = mode === 'note' ? value.trim() : '';
  const choose = (o: string) => send(note ? { choice: o, reason: note } : { choice: o });
  const toggle = (m: 'note' | 'text') => { setMode(mode === m ? '' : m); setValue(''); };
  return (
    <div className="flex flex-col gap-2">
      {mode === 'note' && <Textarea data-answer aria-label="Note" placeholder="Your note goes with the option you tap" maxLength={2000} value={value} onChange={(e) => setValue(e.target.value)} className="w-full max-h-[12lh]" />}
      {labels.filter((o) => o !== YOU_DECIDE).map((o) => (
        <button key={o} type="button" disabled={busy} onClick={() => choose(o)} className={rowClass}>
          <span className="flex flex-wrap items-center gap-2 text-sm font-semibold [overflow-wrap:anywhere]">
            {o}
            {pick >= 0 && o === d.options[pick] && <Badge tone="accent">Suggested</Badge>}
          </span>
          {d.optionDescriptions?.[o] && <span className="text-[13px] font-normal text-muted [overflow-wrap:anywhere]">{d.optionDescriptions[o]}</span>}
        </button>
      ))}
      <div className="flex flex-wrap gap-1.5">
        {labels.includes(YOU_DECIDE) && <Button variant="ghost" size="sm" disabled={busy} onClick={() => choose(YOU_DECIDE)}>{YOU_DECIDE}</Button>}
        {d.freeText && <Button variant="ghost" size="sm" aria-expanded={mode === 'note'} onClick={() => toggle('note')}>{mode === 'note' ? 'Remove note' : 'Add a note'}</Button>}
        {d.freeText && <Button variant="ghost" size="sm" aria-expanded={mode === 'text'} onClick={() => toggle('text')}>Something else…</Button>}
      </div>
      {mode === 'text' && <Textarea data-answer aria-label="Your answer" maxLength={2000} value={value} onChange={(e) => setValue(e.target.value)} className="w-full max-h-[12lh]" />}
      {mode === 'text' && <Button variant="primary" disabled={busy || !value.trim()} onClick={() => send({ choice: value, text: value })} className="self-start">Send</Button>}
    </div>
  );
}

const isRichQuestion = (d: Question) =>
  Boolean(d.header || d.title || d.detail || d.suggested != null || d.freeText || Object.keys(d.optionDescriptions ?? {}).length);

function EvidenceFold({ evidence, rich }: { evidence: string | null; rich: boolean }) {
  if (!evidence) return null;
  return (
    <details className="text-[13px] text-ink-2">
      <summary className="focus-ring flex min-h-11 cursor-pointer items-center rounded-lg text-[12.5px] font-medium text-link sm:min-h-8">
        {rich ? 'Why this matters' : 'Evidence'}
      </summary>
      <pre className="m-0 mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-soft p-2.5 font-mono text-[12px] [overflow-wrap:anywhere]">{evidence}</pre>
    </details>
  );
}

/** A question an extension escalated to a person; each option is a button. */
export function QuestionCard({ sessionKey, d, now, title, done }: { sessionKey: string; d: Question; now: number; title?: string; done?: (answer?: Resolution) => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [answered, setAnswered] = useState<number>();
  const choose = (answer: Resolution) => {
    if (busy) return;
    setBusy(true);
    setError('');
    void answerQuestion(sessionKey, d.id, answer).then(() => { setAnswered(d.askedAt); done?.(answer); }, (e) => setError(errMsg(e))).finally(() => setBusy(false));
  };
  const rich = isRichQuestion(d);
  if (answered === d.askedAt) return null;
  return (
    <Card as="section" id={needId(d.id)} aria-label="Question" className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <Badge tone="warning" shape="tag">NEEDS YOU</Badge>
        {d.header && <Badge tone="neutral" shape="tag">{d.header}</Badge>}
        {d.askedAt > 0 && <time className="ml-auto text-xs tabular-nums text-muted">{age(new Date(d.askedAt).toISOString(), now)}</time>}
      </div>
      <p className="m-0 text-[14.5px] font-semibold [overflow-wrap:anywhere]">{d.title ? <Headline text={d.title} /> : d.question}</p>
      {d.detail && <div className="text-[13.5px] text-ink-2"><Markdown text={d.detail} /></div>}
      {title && <a href={`#/s/${encodeURIComponent(sessionKey)}`} className="focus-ring line-clamp-2 text-[13px] text-link no-underline hover:underline max-lg:-my-2 max-lg:py-3 [overflow-wrap:anywhere]">{title}</a>}
      <EvidenceFold evidence={d.evidence} rich={rich} />
      {error && <Alert>{error}</Alert>}
      {rich ? <Options d={d} busy={busy} send={choose} /> : (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(7.5rem,1fr))] gap-2">
          {d.options.map((o) => <Button key={o} variant="secondary" disabled={busy} onClick={() => choose({ choice: o })} className="[overflow-wrap:anywhere]">{o}</Button>)}
        </div>
      )}
    </Card>
  );
}

function ActiveQuestions({ sessionKey, items }: { sessionKey: string; items: Question[] }) {
  const now = useNow(15_000);
  return <>{items.map((q) => <QuestionCard key={q.id} sessionKey={sessionKey} d={q} now={now} />)}</>;
}

/** The session view's open questions, as the session's socket reports them. */
export function SessionQuestions({ sessionKey, items }: { sessionKey: string; items: Question[] }) {
  return items.length > 0 ? <ActiveQuestions sessionKey={sessionKey} items={items} /> : null;
}
