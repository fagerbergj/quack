/** Tag for an ask notification; matches the distributor's push payload. */
export const askTag = (session: string, id: string) => `ask:${session}:${id}`;

async function closeMatching(match: (n: Notification) => boolean): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  const list = await reg?.getNotifications?.().catch(() => []);
  for (const n of list ?? []) if (match(n)) n.close();
}

/** Closes any active OS notification for this ask (approval or question). */
export const dismissAskNotification = (session: string, id: string) =>
  closeMatching((n) => n.tag === askTag(session, id));

export type SyncNotificationsOptions = {
  /** Session currently open in the UI; non-ask notifications for it dismiss on view. */
  openSession?: string;
  /** Session rows from the catalog; ask notifications for any row with pendingAsks === 0 dismiss. */
  rows?: ReadonlyArray<{ key: string; pendingAsks: number }>;
  /** Exact set of still-pending ask tags (scoped to `scopeSession` when set, else global). */
  pendingAskTags?: ReadonlySet<string>;
  scopeSession?: string;
};

function shouldClose(n: Notification, opts: SyncNotificationsOptions): boolean {
  const data = n.data as { session?: string; ask?: { id?: string } } | null;
  const session = data?.session;
  const isAsk = n.tag.startsWith('ask:') || Boolean(data?.ask);
  if (opts.openSession && session === opts.openSession && !isAsk) return true;
  if (!isAsk) return false;
  if (opts.pendingAskTags && (!opts.scopeSession || session === opts.scopeSession) && !opts.pendingAskTags.has(n.tag)) return true;
  if (!opts.rows || !session) return false;
  return opts.rows.some((r) => r.key === session && r.pendingAsks === 0);
}

/** Closes stale OS notifications when a session is opened or its pending asks resolve. */
export const syncNotifications = (opts: SyncNotificationsOptions) => closeMatching((n) => shouldClose(n, opts));
