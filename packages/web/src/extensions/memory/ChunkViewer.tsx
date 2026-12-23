import { useEffect, useState } from 'react';
import { Badge, Button } from '../../ui/index.ts';
import { getSessionChunks, type ArchiveChunk, type SessionChunksResponse } from './api.ts';
import { formatUrlLabel, kindLabel, safeExternalUrl } from './format.ts';

const PAGE_SIZE = 5;

export function SourceUrls({ urls, maxVisible = 3 }: { urls: string[]; maxVisible?: number }) {
  const [expanded, setExpanded] = useState(false);
  const valid = urls.flatMap((raw) => {
    const href = safeExternalUrl(raw);
    return href ? [{ raw, href }] : [];
  });
  if (valid.length === 0) return null;
  const shown = expanded ? valid : valid.slice(0, maxVisible);
  const hiddenCount = valid.length - shown.length;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {shown.map(({ raw, href }) => (
        <a
          key={href}
          href={href}
          target="_blank"
          rel="noreferrer"
          title={raw}
          className="focus-ring inline-flex max-w-full items-center rounded-md bg-link-bg px-2 py-0.5 text-xs font-medium text-link no-underline hover:underline"
        >
          <span className="truncate">{formatUrlLabel(raw)}</span>
        </a>
      ))}
      {hiddenCount > 0 && (
        <Button size="sm" variant="ghost" onClick={() => setExpanded(true)} className="h-auto min-h-7 px-2 py-1 text-xs">
          +{hiddenCount} more
        </Button>
      )}
    </div>
  );
}

function CopyChunkButton({ text, chunkIdx }: { text: string; chunkIdx: number }) {
  const [copied, setCopied] = useState<'ok' | 'failed'>();
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(undefined), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () => {
    if (!navigator.clipboard) return setCopied('failed');
    void navigator.clipboard.writeText(text).then(() => setCopied('ok'), () => setCopied('failed'));
  };
  return (
    <>
      <button
        type="button"
        onClick={copy}
        aria-label={copied === 'ok' ? `Copied chunk #${chunkIdx}` : `Copy chunk #${chunkIdx}`}
        className="focus-ring inline-flex min-h-7 cursor-pointer items-center rounded-md border border-line bg-surface px-2 text-[11px] font-medium text-ink-2 hover:bg-soft hover:text-ink"
      >
        {copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Failed' : 'Copy'}
      </button>
      {copied && <span role="status" className="sr-only">{copied === 'ok' ? 'Copied' : 'Could not copy'}</span>}
    </>
  );
}

function ChunkItem({ chunk, matched }: { chunk: ArchiveChunk; matched: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const longText = chunk.text.length > 480 || chunk.text.split('\n').length > 8;
  return (
    <article className={`border-l-2 py-2.5 pl-3 ${matched ? 'border-l-accent' : 'border-l-line'}`}>
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
        <span className="font-mono font-semibold tabular-nums text-ink-2">#{chunk.chunkIdx}</span>
        <span className="rounded border border-line bg-surface px-1.5 py-0.5 text-[11px] font-medium text-ink-2">
          {chunk.sourceKind === 'tool_result' ? `tool:${chunk.artifactKind || 'tool'}` : kindLabel(chunk.artifactKind)}
        </span>
        {matched && <Badge tone="accent">Matched</Badge>}
        {chunk.heading && <span className="font-medium text-ink-2">{chunk.heading}</span>}
        <span className="ml-auto flex items-center gap-1.5">
          {chunk.date && <span className="tabular-nums">{chunk.date}</span>}
          <CopyChunkButton text={chunk.text} chunkIdx={chunk.chunkIdx} />
        </span>
      </div>
      <p className={`m-0 text-[13px] leading-relaxed break-words whitespace-pre-wrap text-ink ${!expanded && longText ? 'line-clamp-6' : ''}`}>
        {chunk.text}
      </p>
      {longText && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="focus-ring mt-1 inline-flex min-h-7 cursor-pointer items-center rounded border-0 bg-transparent px-1 py-1 text-xs font-medium text-link hover:underline"
        >
          {expanded ? 'Show less' : 'Show full chunk'}
        </button>
      )}
      {chunk.context && (
        <div className="mt-2 border-l border-line pl-2.5">
          <div className="mb-0.5 text-[11px] font-semibold tracking-wide text-muted uppercase">Assistant reply</div>
          <p className="m-0 max-h-40 overflow-y-auto text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-2">{chunk.context}</p>
        </div>
      )}
      {chunk.urls.length > 0 && (
        <div className="mt-2">
          <SourceUrls urls={chunk.urls} maxVisible={3} />
        </div>
      )}
    </article>
  );
}

export function ChunkViewer({
  sessionKey,
  initialStart = 0,
  initialEnd = 4,
  focusChunkIdx,
  onClose,
}: {
  sessionKey: string;
  initialStart?: number;
  initialEnd?: number;
  focusChunkIdx?: number;
  onClose: () => void;
}) {
  const [range, setRange] = useState(() => {
    const start = Math.max(0, initialStart);
    return { start, end: Math.min(Math.max(start, initialEnd), start + PAGE_SIZE - 1) };
  });
  const [state, setState] = useState<{ key: string; data?: SessionChunksResponse; error: string }>({
    key: '',
    error: '',
  });
  const { start, end } = range;
  const reqKey = `${sessionKey}:${start}:${end}`;

  useEffect(() => {
    let alive = true;
    getSessionChunks(sessionKey, { start, end }).then(
      (data) => alive && setState({ key: reqKey, data, error: '' }),
      (err: unknown) => alive && setState((s) => ({ ...s, key: reqKey, error: err instanceof Error ? err.message : String(err) })),
    );
    return () => {
      alive = false;
    };
  }, [sessionKey, start, end, reqKey]);

  const { data, error } = state;
  const loading = state.key !== reqKey;
  const canLoadEarlier = data !== undefined && data.startIdx > 0;
  const canLoadMore = data !== undefined && data.endIdx + 1 < data.totalChunks;

  const showEarlier = () =>
    setRange((r) => {
      const nextEnd = Math.max(0, (data?.startIdx ?? r.start) - 1);
      return { start: Math.max(0, nextEnd - (PAGE_SIZE - 1)), end: nextEnd };
    });

  const showMore = () =>
    setRange((r) => {
      const nextStart = (data?.endIdx ?? r.end) + 1;
      return { start: nextStart, end: nextStart + PAGE_SIZE - 1 };
    });

  return (
    <div className="mt-3 flex flex-col gap-2.5 rounded-xl border border-line bg-soft p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-ink-2">
          {data
            ? `Showing chunks ${data.startIdx}–${data.endIdx} of ${data.totalChunks}`
            : 'Loading context…'}
        </span>
        <div className="flex items-center gap-1.5">
          {canLoadEarlier && (
            <Button size="sm" variant="secondary" disabled={loading} onClick={showEarlier}>
              Earlier chunks
            </Button>
          )}
          {canLoadMore && (
            <Button size="sm" variant="secondary" disabled={loading} onClick={showMore}>
              More chunks
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
      {data && data.chunks.length === 0 && !loading && (
        <p className="m-0 text-xs text-muted">No chunks stored for this session.</p>
      )}
      {data && data.chunks.length > 0 && (
        <div className="flex flex-col gap-2">
          {data.chunks.map((chunk) => (
            <ChunkItem key={chunk.chunkIdx} chunk={chunk} matched={focusChunkIdx === chunk.chunkIdx} />
          ))}
        </div>
      )}
    </div>
  );
}
