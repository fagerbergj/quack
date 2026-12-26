import { useContext, useState, type ReactNode } from 'react';
import { formatTargetName, SessionNamingContext, type SessionNaming } from '../../extension.ts';
import { ActionMenu, Badge, Button, EmptyState, ListCard, MenuDivider, MenuItem, Section } from '../../ui/index.ts';
import type { ArchivedSession, SearchHit } from './api.ts';
import { ChunkViewer, SourceUrls } from './ChunkViewer.tsx';
import { kindLabel, plural } from './format.ts';

function displayTitle(naming: SessionNaming, key: string, title: string, agent = ''): string {
  if (title && title !== key) return title;
  return naming.titleOf({ key, agent, title: undefined });
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function queryTokens(query: string): string[] {
  const raw = query.trim().split(/[\s"'()[\]{},;:]+/).filter((t) => t.length >= 2);
  return [...new Set(raw.map((t) => t.toLowerCase()))].sort((a, b) => b.length - a.length);
}

// Pure React highlighting avoids dangerouslySetInnerHTML while marking matched query tokens.
function highlightSnippet(text: string, query: string): ReactNode {
  const tokens = queryTokens(query);
  if (!tokens.length || !text) return text;
  const re = new RegExp(`(${tokens.map(escapeRegex).join('|')})`, 'gi');
  const parts = text.split(re);
  return parts.map((part, i) => (
    i % 2 === 1
      ? <mark key={i} className="rounded-sm bg-warning-bg px-0.5 text-ink">{part}</mark>
      : part
  ));
}

function SearchHitRow({ hit, query }: { hit: SearchHit; query: string }) {
  const [open, setOpen] = useState(false);
  const naming = useContext(SessionNamingContext);
  const title = displayTitle(naming, hit.sessionKey, hit.title);
  const href = `#/s/${encodeURIComponent(hit.sessionKey)}`;
  const hitKind = hit.sourceKind === 'tool_result'
    ? `tool:${hit.artifactKind ?? 'tool'}`
    : hit.artifactKind
      ? kindLabel(hit.artifactKind)
      : undefined;
  return (
    <li className="flex flex-col gap-2 px-4 py-3.5">
      <div className="flex items-start justify-between gap-2">
        <a href={href} title={title} className="focus-ring line-clamp-2 text-[14px] font-medium leading-snug text-ink no-underline hover:underline [overflow-wrap:anywhere]">
          {title}
        </a>
        <div className="flex flex-none items-center gap-2 whitespace-nowrap">
          {hitKind && <Badge tone="neutral">{hitKind}</Badge>}
          {hit.date && <span className="text-xs text-muted tabular-nums">{hit.date}</span>}
        </div>
      </div>
      {hit.heading && <p className="m-0 text-xs font-medium text-ink-2">{hit.heading}</p>}
      <p className="m-0 text-[13.5px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{highlightSnippet(hit.snippet, query)}</p>
      <SourceUrls urls={hit.urls} maxVisible={3} />
      <div className="flex items-center gap-2 pt-0.5">
        <Button size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide context' : 'Read context'}
        </Button>
      </div>
      {open && (
        <ChunkViewer
          sessionKey={hit.sessionKey}
          initialStart={Math.max(0, hit.chunkIdx - 1)}
          initialEnd={hit.chunkIdx + 2}
          focusChunkIdx={hit.chunkIdx}
          onClose={() => setOpen(false)}
        />
      )}
    </li>
  );
}

export function SearchResults({ hits, query, onClear }: { hits: SearchHit[]; query: string; onClear: () => void }) {
  return (
    <Section
      title={
        <>
          <span>Results</span>{' '}
          <span className="font-normal tabular-nums">{hits.length}</span>
        </>
      }
      label="Search results"
      action={
        <Button size="sm" variant="ghost" onClick={onClear}>
          Back to sessions
        </Button>
      }
    >
      {hits.length === 0 ? (
        <EmptyState
          title={`No matches for "${query}".`}
          detail="Try different keywords, switch search mode, or broaden the scope filter."
        />
      ) : (
        <ListCard>
          {hits.map((hit) => (
            <SearchHitRow key={hit.id} hit={hit} query={query} />
          ))}
        </ListCard>
      )}
    </Section>
  );
}

function SessionRow({
  session,
  onExclude,
  onRestore,
}: {
  session: ArchivedSession;
  onExclude: (session: ArchivedSession) => void;
  onRestore: (session: ArchivedSession) => void;
}) {
  const [inspecting, setInspecting] = useState(false);
  const naming = useContext(SessionNamingContext);
  const title = displayTitle(naming, session.sessionKey, session.title, session.agent);
  const href = `#/s/${encodeURIComponent(session.sessionKey)}`;
  const hasSession = session.sourceKinds.includes('session');
  const hasToolOnly = session.artifactKinds.length === 0 && !hasSession && session.sourceKinds.includes('tool_result');
  const kindTags = [
    ...session.artifactKinds.map((k) => kindLabel(k)),
    ...(hasToolOnly ? ['Tool results'] : []),
  ];
  const agentName = formatTargetName(session.agent);
  const chunkLabel = plural(session.chunks, 'chunk');

  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <a href={href} title={title} className="focus-ring line-clamp-2 text-[14px] font-medium leading-snug text-ink no-underline hover:underline [overflow-wrap:anywhere]">
              {title}
            </a>
            {session.excluded && <Badge tone="danger">Excluded</Badge>}
            {kindTags.map((tag) => <Badge key={tag} tone="neutral">{tag}</Badge>)}
          </div>
          {agentName && <span className="truncate text-[12px] text-muted">{agentName}</span>}
        </div>
        <div className="flex flex-none flex-col items-end gap-0.5 text-right text-xs tabular-nums whitespace-nowrap text-muted">
          {session.date && <span>{session.date}</span>}
          <span className="text-[11px]">{chunkLabel}</span>
        </div>
        <ActionMenu label={`Actions for ${title}`}>
          <MenuItem onSelect={() => setInspecting((v) => !v)}>
            {inspecting ? 'Hide chunks' : 'Inspect chunks'}
          </MenuItem>
          <MenuItem href={href}>Open session</MenuItem>
          <MenuDivider />
          {session.excluded ? (
            <MenuItem onSelect={() => onRestore(session)}>Restore to archive</MenuItem>
          ) : (
            <MenuItem tone="danger" onSelect={() => onExclude(session)}>
              Exclude from archive
            </MenuItem>
          )}
        </ActionMenu>
      </div>
      {inspecting && <ChunkViewer sessionKey={session.sessionKey} initialStart={0} initialEnd={4} onClose={() => setInspecting(false)} />}
    </li>
  );
}

export function SessionList({
  sessions,
  cappedTotal,
  onExclude,
  onRestore,
}: {
  sessions: ArchivedSession[];
  cappedTotal?: number;
  onExclude: (session: ArchivedSession) => void;
  onRestore: (session: ArchivedSession) => void;
}) {
  return (
    <Section
      title={
        <>
          <span>Archived sessions</span>{' '}
          <span className="font-normal tabular-nums">{cappedTotal !== undefined ? `${sessions.length} of ${cappedTotal}` : sessions.length}</span>
        </>
      }
      label="Archived sessions"
    >
      <ListCard>
        {sessions.map((session) => (
          <SessionRow key={session.sessionKey} session={session} onExclude={onExclude} onRestore={onRestore} />
        ))}
      </ListCard>
    </Section>
  );
}
