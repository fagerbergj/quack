import { createHash } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import { defineDoc, ROOT_CONVERSATION_ID, type ToolExecutionApi } from '@earendil-works/pi-durable';

/** `url` is where the page was read, after redirects, and `asked` the URL requested when it differs; `chars` is the extracted text's full length,
 *  which the stored copy may fall short of. Records written before either existed lack it. */
export type SourceRecord = { id: string; url: string; asked?: string; fetchedAt: number; hash: string; chars?: number };

/** A search hit's URL, the first time any search returned it. */
export type Found = { url: string; at: number };

/** Everything the session (root and subagents) fetched, in order, and every search hit; stored on ROOT_CONVERSATION_ID so subagent fetches share sequential ids and count for report checks. */
export const SourcesDoc = defineDoc<{ sources: SourceRecord[]; found?: Found[] }>({
  kind: 'research.sources', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ sources: [], found: [] }), checkpointWhen: () => false,
});

export const MAX_SOURCE_CHARS = 30_000;
export const MAX_STORED_SOURCE_CHARS = 500_000;
export const sourcePath = (hash: string) => `sources/${hash}.txt`;

export type RecordFetchedSourceInput = {
  url: string;
  asked?: string;
  text: string;
  hash?: string;
  chars?: number;
  maxChars?: number;
};

export type RecordedSource = {
  id: string;
  record: SourceRecord;
  formatted: string;
};

/** Persists a fetched page's text to `sources/<hash>.txt`, appends a `[sN]` entry to `SourcesDoc`, and formats the tool output. */
export async function recordFetchedSource(
  api: ToolExecutionApi,
  ctx: Context,
  input: RecordFetchedSourceInput,
): Promise<RecordedSource> {
  const storedText = input.text.slice(0, MAX_STORED_SOURCE_CHARS);
  const totalChars = Math.max(input.chars ?? input.text.length, input.text.length);
  const hash = input.hash ?? createHash('sha256').update(input.text).digest('hex');
  const entry: Omit<SourceRecord, 'id'> = {
    url: input.url,
    ...(input.asked && input.asked !== input.url && { asked: input.asked }),
    fetchedAt: api.now(),
    hash,
    chars: totalChars,
  };
  // Kept for read_source; a failed write is ignored so it loses only that text, not the fetch.
  try {
    await api.env?.writeFile(sourcePath(hash), storedText, ctx);
  } catch {
    // Non-fatal: the fetched snippet is still recorded in SourcesDoc below.
  }
  const id = await api.commit(async (tx) => {
    const doc = await tx.doc(SourcesDoc, ROOT_CONVERSATION_ID);
    const next = `s${doc.sources.length + 1}`;
    doc.sources = [...doc.sources, { id: next, ...entry }];
    return next;
  }, ctx);
  const cap = input.maxChars ?? MAX_SOURCE_CHARS;
  const displayed = input.text.slice(0, cap);
  const kept = totalChars > storedText.length ? ` (only the first ${storedText.length} are kept)` : '';
  const cut = totalChars > displayed.length
    ? `\n… cut at ${displayed.length} of ${totalChars} characters; read the rest with read_source id "${id}" offset ${displayed.length}${kept}`
    : '';
  return {
    id,
    record: { id, ...entry },
    formatted: `[${id}] ${entry.url}\n\n${displayed}${cut}`,
  };
}
