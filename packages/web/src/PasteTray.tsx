import { pastedBlockLabel, type PasteState } from './paste.ts';

function CloseIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-ink-2">
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}

/** Pending link chips and collapsible pasted-text chips inside a composer. */
export function PasteTray({ paste }: { paste: PasteState }) {
  if (!paste.hasItems) return null;
  const expanded = paste.blocks.find((b) => b.id === paste.expandedId);
  return (
    <div className="pointer-events-auto flex flex-col gap-1.5 px-1">
      <ul data-unsaved="true" className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0">
        {paste.links.map((link) => {
          const tip = link.stripped > 0
            ? `${link.url} (${link.stripped} tracking ${link.stripped === 1 ? 'param' : 'params'} stripped)`
            : link.url;
          return (
            <li key={link.id} className="inline-flex max-w-full items-center gap-1 rounded-full border border-line-strong bg-soft py-0.5 pr-1 pl-2.5 text-[12.5px] text-ink-2">
              <LinkIcon />
              <a href={link.url} target="_blank" rel="noopener noreferrer" title={tip} className="max-w-[260px] truncate text-ink no-underline hover:underline">
                {link.label}
              </a>
              {link.stripped > 0 && (
                <span className="flex-none rounded bg-surface px-1 text-[10.5px] text-ink-2" title={`${link.stripped} tracking ${link.stripped === 1 ? 'parameter' : 'parameters'} removed`}>
                  cleaned
                </span>
              )}
              <button
                type="button"
                aria-label={`Remove link ${link.label}`}
                onClick={() => paste.removeLink(link.id)}
                className="grid size-6 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-2 hover:bg-surface hover:text-ink"
              >
                <CloseIcon />
              </button>
            </li>
          );
        })}
        {paste.blocks.map((block) => {
          const isOpen = paste.expandedId === block.id;
          const label = pastedBlockLabel(block);
          const preview = block.text.slice(0, 120).replace(/\s+/g, ' ').trim();
          return (
            <li key={block.id} className="inline-flex max-w-full items-center gap-1 rounded-full border border-line-strong bg-soft py-0.5 pr-1 pl-2.5 text-[12.5px] text-ink-2">
              <button
                type="button"
                aria-expanded={isOpen}
                title={`${preview}${block.text.length > 120 ? '…' : ''} — click or press Ctrl+X to ${isOpen ? 'collapse' : 'expand'}`}
                onClick={() => paste.toggleExpand(block.id)}
                className="cursor-pointer border-0 bg-transparent p-0 font-mono text-[12px] text-ink hover:underline"
              >
                {label}
              </button>
              <span className="hidden text-[11px] text-ink-2 sm:inline" aria-hidden="true">Ctrl+X</span>
              <button
                type="button"
                aria-label={`Remove ${label}`}
                onClick={() => paste.removeBlock(block.id)}
                className="grid size-6 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-2 hover:bg-surface hover:text-ink"
              >
                <CloseIcon />
              </button>
            </li>
          );
        })}
      </ul>
      {expanded && (
        <div className="flex flex-col gap-1 rounded-2xl border border-line-strong bg-surface p-2 shadow-card">
          <div className="flex items-center justify-between gap-2 px-1 text-[12px] text-ink-2">
            <span className="font-mono">{pastedBlockLabel(expanded)}</span>
            <button
              type="button"
              onClick={() => paste.toggleExpand(expanded.id)}
              className="cursor-pointer rounded-md border-0 bg-transparent px-1.5 py-0.5 text-[12px] text-link hover:bg-soft"
            >
              Collapse (Ctrl+X)
            </button>
          </div>
          <textarea
            aria-label={`Pasted text ${pastedBlockLabel(expanded)}`}
            value={expanded.text}
            onChange={(e) => paste.updateBlock(expanded.id, e.target.value)}
            onBlur={() => paste.pruneEmpty(expanded.id)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'x' && (e.currentTarget.selectionStart ?? 0) === (e.currentTarget.selectionEnd ?? 0)) {
                e.preventDefault();
                paste.toggleExpand(expanded.id);
              }
            }}
            rows={Math.min(10, Math.max(3, expanded.lines))}
            className="max-h-56 w-full resize-y rounded-lg border border-line bg-soft p-2 font-mono text-[12.5px] leading-relaxed text-ink outline-none focus-visible:border-accent-ink"
          />
        </div>
      )}
    </div>
  );
}
