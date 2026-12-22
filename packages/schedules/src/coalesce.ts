import { createHash } from 'node:crypto';
import { minTrust, type SessionSubmission } from '@quack/sdk';

export type CoalescedItem = {
  submission: SessionSubmission;
  dedupeKey: string;
  roundKey?: string;
};

type BatchEntry = {
  triggerId: string;
  items: CoalescedItem[];
  timer: NodeJS.Timeout;
};

/** Merges one or more buffered event submissions for the same target session into a single start/steer message. */
export function mergeSubmissions(triggerId: string, items: readonly CoalescedItem[]): SessionSubmission {
  const first = items[0]!.submission;
  if (items.length === 1) return first;
  let trust = first.trust;
  for (const item of items.slice(1)) trust = minTrust(trust, item.submission.trust);
  const hash = createHash('sha256')
    .update(items.map((i) => i.dedupeKey).sort().join('\0'))
    .digest('hex')
    .slice(0, 16);
  const input = `[${items.length} bundled events]\n\n${items.map((i) => i.submission.input).join('\n\n---\n\n')}`;
  return {
    ...first,
    ...(trust !== undefined && { trust }),
    input,
    requestId: `trigger:${triggerId}:batch:${hash}`,
  };
}

/** Buffers burst event triggers for the same (trigger, sessionKey) over a fixed window and flushes one bundled submission. */
export function createEventCoalescer() {
  const batches = new Map<string, BatchEntry>();

  function has(batchKey: string, dedupeKey: string): boolean {
    return batches.get(batchKey)?.items.some((i) => i.dedupeKey === dedupeKey) ?? false;
  }

  function enqueue(
    batchKey: string,
    triggerId: string,
    item: CoalescedItem,
    windowMs: number,
    onFlush: (merged: SessionSubmission, items: CoalescedItem[]) => void,
  ): boolean {
    const existing = batches.get(batchKey);
    if (existing) {
      if (existing.items.some((i) => i.dedupeKey === item.dedupeKey)) return false;
      existing.items.push(item);
      return true;
    }
    const entry: BatchEntry = {
      triggerId,
      items: [item],
      timer: setTimeout(() => {
        batches.delete(batchKey);
        onFlush(mergeSubmissions(triggerId, entry.items), entry.items);
      }, windowMs),
    };
    entry.timer.unref();
    batches.set(batchKey, entry);
    return true;
  }

  function stop(): void {
    for (const entry of batches.values()) clearTimeout(entry.timer);
    batches.clear();
  }

  return { has, enqueue, stop };
}
