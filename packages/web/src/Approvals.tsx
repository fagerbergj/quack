import { useCallback, useEffect, useState } from 'react';
import type { Approval } from './api.ts';
import { ApprovalCard } from './Needs.tsx';

/** The session's pending approvals, as its socket reports them; a decided card goes at once rather than when the session's next frame lands. */
export function useApprovals(pending: Approval[]) {
  const [decided, setDecided] = useState<string[]>([]);
  const decide = useCallback((id: string) => setDecided((d) => [...d, id]), []);
  return { items: pending.filter((a) => !decided.includes(a.id)), decide };
}

function ActiveApprovals({ sessionKey, title, items, decide }: { sessionKey: string; title: string; items: Approval[]; decide: (id: string) => void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  return (
    <>
      {items.map((a) => <ApprovalCard key={a.id} sessionKey={sessionKey} title={title} a={a} now={now} done={() => decide(a.id)} inSession />)}
    </>
  );
}

export function ApprovalCards(props: { sessionKey: string; title: string; items: Approval[]; decide: (id: string) => void }) {
  return props.items.length > 0 ? <ActiveApprovals {...props} /> : null;
}
