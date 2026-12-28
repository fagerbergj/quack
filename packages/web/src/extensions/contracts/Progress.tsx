import { listAsks, type Ask } from '../../api.ts';
import { Markdown } from '../../Markdown.tsx';
import { Card, DisclosureCard } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { Inline } from './Info.tsx';
import { Desc } from './Review.tsx';

/** This session's answered questions, oldest first, from the Sessions API's asks; none when the read fails. */
export const decidedQuestions = (key: string): Promise<Ask[]> =>
  listAsks('type:question state:resolved', key).then((asks) => asks.sort((a, b) => a.createdAt.localeCompare(b.createdAt)), () => []);

const NONE: Ask[] = [];
const titleOf = (a: Ask) => a.prompt?.title || a.prompt?.question || 'Question';

/** The questions the person already answered, the design decisions behind the contract; read again whenever one is answered or a run ends. */
export function Decided({ sessionKey, asked, running, open }: { sessionKey: string; asked: number; running: boolean; open: boolean }) {
  const { data } = useLoad(() => decidedQuestions(sessionKey), [sessionKey, asked, running], NONE);
  if (!data.length) return null;
  return (
    <DisclosureCard key={open ? 'open' : 'closed'} defaultOpen={open} title={`${data.length} ${data.length === 1 ? 'decision' : 'decisions'} so far`}>
      <dl className="m-0 divide-y divide-line">
        {data.map((a) => {
          const answer = a.resolution?.text || a.resolution?.choice;
          return (
            <div key={a.id} className="flex flex-col gap-1 py-2.5 [overflow-wrap:anywhere] first:pt-0 last:pb-0">
              <dt className="text-[12.5px] font-medium leading-snug text-muted"><Inline text={titleOf(a)} /></dt>
              {answer && <dd className="m-0 text-[13.5px] leading-relaxed text-ink"><Desc text={answer} bare="Read answer" /></dd>}
              {a.resolution?.reason && <dd className="m-0 text-[12.5px] leading-relaxed text-muted"><Inline text={a.resolution.reason} /></dd>}
            </div>
          );
        })}
      </dl>
    </DisclosureCard>
  );
}

/** Before the first version: what the run is doing now and the brief it works from. */
export function Progress({ activity, brief, waiting }: { activity: string; brief?: string; waiting: boolean }) {
  return (
    <section aria-label="Progress" className="flex flex-col gap-3">
      <Card className="flex flex-col gap-2">
        <p role="status" className="m-0 flex items-center gap-2 text-[14px] font-semibold">
          <span aria-hidden="true" className={`h-2 w-2 flex-none rounded-full ${waiting ? 'bg-warning' : 'bg-accent'}`} />
          {activity}
        </p>
        <p className="m-0 text-[13px] text-muted">No version yet — the first draft appears here automatically.</p>
      </Card>
      {brief && (
        <DisclosureCard title="Brief" keepMounted>
          <div className="text-[13.5px] text-ink-2"><Markdown text={brief} /></div>
        </DisclosureCard>
      )}
    </section>
  );
}
