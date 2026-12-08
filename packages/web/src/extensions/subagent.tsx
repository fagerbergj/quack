import { useContext, useState } from 'react';
import { conversationMessages } from '../api.ts';
import { SessionKeyContext, type Extension } from '../extension.ts';
import { Markdown } from '../Markdown.tsx';
import { useLoad } from '../useLoad.ts';

const idOf = (details: unknown) => (details as { conversationId?: unknown } | null | undefined)?.conversationId;

function Child({ sessionKey, id, rev }: { sessionKey: string; id: string; rev: number }) {
  const { data, error, reload } = useLoad(() => conversationMessages(sessionKey, id), [sessionKey, id, rev], undefined);
  if (error) return <p className="m-0 text-[13px] text-danger">{`Could not load the subagent: ${error}`}</p>;
  if (!data) return <p className="m-0 text-[13px] text-muted">Loading…</p>;
  const { messages, hasMore } = data;
  return (
    <div className="flex flex-col gap-2">
      {hasMore && <p className="m-0 text-[12px] text-muted">{`Showing the latest ${messages.length} messages.`}</p>}
      {messages.length === 0 ? (
        <p className="m-0 text-[13px] text-muted">No messages yet.</p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-3 p-0">
          {messages.map((m, i) => (
            <li key={i}>
              <p className="m-0 text-[12px] text-muted">{m.role === 'user' ? 'Task' : 'Subagent'}</p>
              <Markdown text={m.text} />
            </li>
          ))}
        </ol>
      )}
      <button type="button" onClick={reload} className="min-h-11 self-start cursor-pointer border-0 bg-transparent p-0 text-[12px] text-muted hover:text-ink sm:min-h-[34px]">
        Refresh
      </button>
    </div>
  );
}

/** A subagent call's child messages, nested under the call; re-fetched on reopen or manual refresh. Nothing when the call recorded no child. */
export function SubagentTranscript({ details }: { details: unknown }) {
  const sessionKey = useContext(SessionKeyContext);
  const [state, setState] = useState({ open: false, rev: 0 });
  const id = idOf(details);
  if (!sessionKey || typeof id !== 'string') return null;
  return (
    <details
      onToggle={(e) => {
        const isOpen = e.currentTarget.open;
        setState((s) => (s.open === isOpen ? s : { open: isOpen, rev: isOpen ? s.rev + 1 : s.rev }));
      }}
      className="text-[13px]"
    >
      <summary className="min-h-11 cursor-pointer text-muted hover:text-ink lg:min-h-0">Subagent transcript</summary>
      <div className="ml-1.5 border-l-2 border-line pl-4">{state.open && <Child sessionKey={sessionKey} id={id} rev={state.rev} />}</div>
    </details>
  );
}

export const subagent: Extension = {
  toolCall: (name, details) => (name === 'subagent' ? <SubagentTranscript details={details} /> : null),
};
