import { Markdown } from '../../Markdown.tsx';
import { Badge, Card } from '../../ui/index.ts';

type ParsedTranscript = {
  document?: { name?: string };
  topic?: string;
  pages?: Array<{ page?: number; text?: string }>;
};

function parseTranscript(content: string): ParsedTranscript | undefined {
  try {
    const parsed = JSON.parse(content) as ParsedTranscript;
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.pages) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Readable page-by-page view of a sealed `remarkable.transcript` JSON artifact. */
export function TranscriptCard({ content }: { content: string }) {
  const parsed = parseTranscript(content);
  if (!parsed) {
    return (
      <Card as="section" aria-label="Transcript" className="p-5 text-sm leading-relaxed text-ink">
        <Markdown text={content} />
      </Card>
    );
  }
  const pages = parsed.pages ?? [];
  const name = parsed.document?.name || 'Transcript';
  return (
    <Card as="section" aria-label="Transcript" className="flex flex-col gap-5 p-5 text-sm leading-relaxed text-ink">
      <header className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
        <h2 className="m-0 text-base font-semibold text-ink">{name}</h2>
        {parsed.topic && <Badge tone="neutral">{parsed.topic}</Badge>}
        <span className="ml-auto text-xs text-muted">{`${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`}</span>
      </header>
      <div className="flex flex-col gap-5">
        {pages.map((p, i) => (
          <article key={p.page ?? i} className="flex flex-col gap-1.5 border-b border-line pb-4 last:border-b-0 last:pb-0">
            <p className="m-0 text-xs font-semibold tracking-[.04em] text-muted uppercase">{`Page ${p.page ?? i + 1}`}</p>
            <Markdown text={p.text ?? ''} />
          </article>
        ))}
      </div>
    </Card>
  );
}

export const transcriptCard = (content: string) => <TranscriptCard content={content} />;
