import { useContext, useState } from 'react';
import { formatTargetName, SessionNamingContext, type SessionNaming } from '../../extension.ts';
import { ActionMenu, Badge, Button, EmptyState, ListCard, MenuDivider, MenuItem, Section } from '../../ui/index.ts';
import type { ArchivedSession, SearchHit } from './api.ts';
import { ChunkViewer, SourceUrls } from './ChunkViewer.tsx';
import { kindLabel, plural } from './format.ts';

function displayTitle(naming: SessionNaming, key: string, title: string, agent = ''): string {
  if (title && title !== key) return title;
  return naming.titleOf({ key, agent, title: undefined });
}

function SearchHitRow({ hit }: { hit: SearchHit }) {
  const [open, setOpen] = useState(false);
  const naming = useContext(SessionNamingContext);
  const title = displayTitle(naming, hit.sessionKey, hit.title);
  const href = `#/s/${encodeURIComponent(hit.sessionKey)}`;
  return (
    <li className="flex flex-col gap-2 px-4 py-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <a href={href} className="focus-ring text-[14.5px] font-semibold text-ink no-underline hover:underline [overflow-wrap:anywhere]">
            {title}
          </a>
          <span
            title={hit.artifactKind ?? undefined}
            className="rounded border border-line bg-soft px-1.5 py-0.5 text-[11px] font-medium text-ink-2"
          >
            {hit.sourceKind === 'tool_result' ? `tool:${hit.artifactKind ?? 'tool'}` : kindLabel(hit.artifactKind)}
          </span>
        </div>
        <span className="flex-none text-xs text-muted tabular-nums">{hit.date}</span>
      </div>
      {hit.heading && <p className="m-0 text-xs font-medium text-ink-2">{hit.heading}</p>}
      <p className="m-0 text-[13.5px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{hit.snippet}</p>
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
            <SearchHitRow key={hit.id} hit={hit} />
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
  const showSessionBadge = hasSession || (session.artifactKinds.length === 0 && !hasToolOnly);

  const kinds = [
    ...session.artifactKinds.map((k) => kindLabel(k)),
    ...(showSessionBadge ? ['Session'] : []),
    ...(hasToolOnly ? ['Tool results'] : []),
  ];

  return (
    <li className="px-4 py-3">
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <a href={href} className="focus-ring text-[14.5px] font-semibold text-ink no-underline hover:underline [overflow-wrap:anywhere]">
              {title}
            </a>
            {session.excluded && <Badge tone="danger">Excluded</Badge>}
            {kinds.map((label, i) => (
              <span
                key={`${label}-${i}`}
                title={session.artifactKinds[i]}
                className="rounded border border-line bg-soft px-1.5 py-0.5 text-[11px] font-medium text-ink-2"
              >
                {label}
              </span>
            ))}
          </div>
          <span className="text-[12.5px] text-muted tabular-nums">
            {[session.date, plural(session.chunks, 'chunk'), formatTargetName(session.agent)].filter(Boolean).join(' · ')}
          </span>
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
