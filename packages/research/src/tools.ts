import { createHash } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import { arr, int, obj, opt, str } from '@earendil-works/pi-schema';
import { defineDoc, defineTool, ROOT_CONVERSATION_ID, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { extractText, getDocumentProxy } from 'unpdf';
import { safeGet } from './net.ts';

export type ResearchConfig = {
  /** Exa's API origin; tests point it at a fake server. */
  exaUrl?: string;
  maxFetchBytes?: number;
  /** Install the `submit_report` artifact and judge rubric; default true. Set false for agents that only need the web tools. */
  report?: boolean;
  /** Hide research tools from the initial prompt so `load_skill` / `tool_search` activate them on demand. */
  deferred?: boolean;
};

/** `url` is where the page was read, after redirects, and `asked` the URL requested when it differs; `chars` is the extracted text's full length,
 *  which the stored copy may fall short of. Records written before either existed lack it. */
export type SourceRecord = { id: string; url: string; asked?: string; fetchedAt: number; hash: string; chars?: number };

/** A search hit's URL, the first time any search returned it. */
export type Found = { url: string; at: number };

/** Everything the session (root and subagents) fetched, in order, and every search hit; stored on ROOT_CONVERSATION_ID so subagent fetches share sequential ids and count for report checks. */
export const SourcesDoc = defineDoc<{ sources: SourceRecord[]; found?: Found[] }>({
  kind: 'research.sources', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ sources: [], found: [] }), checkpointWhen: () => false,
});

const MAX_CHARS = 30_000;
const MAX_STORED_CHARS = 500_000;
export const sourcePath = (hash: string) => `sources/${hash}.txt`;

/** The text kept for a fetched source, looked up by its id and keyed by the recorded hash; best-effort per session directory, so undefined when none was kept (a failed write, a fork with a fresh directory). */
export async function sourceText(api: ToolExecutionApi, id: string, ctx: Context): Promise<string | undefined> {
  return (await stored(api, id, ctx))?.text;
}

async function stored(api: ToolExecutionApi, id: string, ctx: Context) {
  const rec = (await api.snapshot(SourcesDoc, ROOT_CONVERSATION_ID, ctx))?.sources.find((s) => s.id === id);
  const read = rec && (await api.env?.readTextFile(sourcePath(rec.hash), ctx));
  return rec && read?.ok ? { text: read.value, chars: rec.chars ?? read.value.length } : undefined;
}

const error = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
  const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
});

// shortcut: regex stripping, no readability pass or script-rendered content; upgrade if pages come back as nav boilerplate.
export function htmlToText(html: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const body = html
    .replace(/<(script|style|noscript|svg|head|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    // Opening and closing block tags both break the line (a run of them breaks it once), or a <summary> label fuses with the quote under it; inline tags vanish so words stay whole.
    .replace(/<\/?t[dh]\b[^>]*>/gi, ' ')
    .replace(/(?:\s*<\/?(?:p|div|br|hr|li|[duo]l|d[dt]|h[1-6]|tr|t(?:able|head|body|foot)|caption|blockquote|pre|figure|figcaption|details|summary|section|article|aside|header|footer|nav|main|address|form|fieldset|legend)\b[^>]*>)+\s*/gi, '\n')
    .replace(/<[^>]+>/g, '');
  const text = decode(body).replace(/[ \t\f\r]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return title ? `${decode(title).trim()}\n\n${text}` : text;
}

async function pdfToText(body: Buffer): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(body));
  return (await extractText(pdf, { mergePages: true })).text;
}

async function toText(body: Buffer, contentType: string): Promise<string> {
  if (/pdf/i.test(contentType) || body.subarray(0, 5).toString() === '%PDF-') return pdfToText(body);
  if (/html/i.test(contentType)) return htmlToText(body.toString('utf8'));
  if (/^text\/|json|xml/i.test(contentType)) return body.toString('utf8');
  throw new Error(`cannot read ${contentType || 'an unknown content type'}; only HTML, PDF and text are supported`);
}

const MAX_BATCH = 5;
const CONCURRENCY = 3;
const BATCH_CHARS = 90_000;
const batch = (what: string) => arr(str(), { minItems: 1, maxItems: MAX_BATCH, description: what });

/** Results in input order, at most CONCURRENCY running at once; fn must catch its own failures so one item cannot fail the batch. */
async function mapLimit<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = Array.from<R>({ length: items.length });
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

type Page = { text: string; record: Omit<SourceRecord, 'id'> } | { failed: string };

export function webFetchTool(config: ResearchConfig, isPublic?: (ip: string) => boolean) {
  const load = async (url: string): Promise<Page> => {
    try {
      // Eval-only VCR proxy; unset in production so safeGet enforces public-address and redirect checks.
      const proxy = !isPublic ? process.env.QUACK_EVAL_FETCH_PROXY : undefined;
      const got = await safeGet(url, { maxBytes: config.maxFetchBytes ?? 5_000_000, timeoutMs: 20_000, isPublic, proxy });
      if (got.status >= 400) return { failed: `${got.url} answered ${got.status}` };
      const text = await toText(got.body, got.contentType);
      return { text, record: { url: got.url, ...(got.url !== url && { asked: url }), fetchedAt: 0, hash: createHash('sha256').update(got.body).digest('hex'), chars: text.length } };
    } catch (err) {
      return { failed: `cannot fetch ${url}: ${(err as Error).message}` };
    }
  };
  const sourceNote = config.report === false ? 'for read_source.' : 'cite that id in the report.';
  return defineTool({
    name: 'web_fetch',
    description: `Fetch up to ${MAX_BATCH} public web pages or PDFs at once and return each one's text. A fetched page starts with a source id such as [s1]; ${sourceNote} A failed URL is reported on its own and does not fail the others. Private and local addresses are refused.`,
    parameters: obj({ urls: batch('http(s) URLs') }, { open: true }),
    async execute(args, api, ctx) {
      // Network in parallel, bookkeeping one by one in input order so source ids do not depend on which page answers first.
      const pages = await mapLimit(args.urls, load);
      const cap = Math.min(MAX_CHARS, Math.floor(BATCH_CHARS / args.urls.length));
      const parts: string[] = [];
      for (const page of pages) {
        if ('failed' in page) {
          parts.push(page.failed);
          continue;
        }
        const record = { ...page.record, fetchedAt: api.now() };
        // Kept for read_source; a failed write is ignored so it loses only that text, not the fetch.
        await api.env?.writeFile(sourcePath(record.hash), page.text.slice(0, MAX_STORED_CHARS), ctx);
        const id = await api.commit(async (tx) => {
          const doc = await tx.doc(SourcesDoc, ROOT_CONVERSATION_ID);
          const next = `s${doc.sources.length + 1}`;
          doc.sources = [...doc.sources, { id: next, ...record }];
          return next;
        }, ctx);
        const kept = page.text.length > MAX_STORED_CHARS ? ` (only the first ${MAX_STORED_CHARS} are kept)` : '';
        const cut = page.text.length > cap ? `\n… cut at ${cap} of ${page.text.length} characters; read the rest with read_source id "${id}" offset ${cap}${kept}` : '';
        parts.push(`[${id}] ${record.url}\n\n${page.text.slice(0, cap)}${cut}`);
      }
      const text = parts.join('\n\n---\n\n');
      return pages.every((p) => 'failed' in p) ? error(text) : { output: [{ type: 'text', text }] };
    },
  });
}

export function readSourceTool() {
  return defineTool({
    name: 'read_source',
    description: `Read a window of ${MAX_CHARS} characters from an already fetched source, by its [sN] id and a character offset. Use it to continue a page web_fetch cut off; it never refetches.`,
    parameters: obj({ id: str({ description: 'Source id such as s1' }), offset: int({ minimum: 0, description: 'Character to start at' }) }, { open: true }),
    replay: 'safe',
    async execute(args, api, ctx) {
      const id = args.id.replace(/^\[|\]$/g, '');
      const source = await stored(api, id, ctx);
      if (source === undefined) return error(`no stored text for source ${id}; ids come from web_fetch results in this session`);
      const { text, chars } = source;
      const end = args.offset + MAX_CHARS;
      const body = text.slice(args.offset, end);
      const last = chars > text.length ? `\n… end of the stored text of source ${id}: only its first ${text.length} of ${chars} characters were kept, so the rest cannot be read` : `\n… end of source ${id} (${text.length} characters)`;
      const next = end < text.length ? `\n… ${end} of ${chars} characters; continue with read_source id "${id}" offset ${end}` : last;
      return { output: [{ type: 'text', text: body + next }] };
    },
  });
}

type ExaResult = { title?: string; url: string; publishedDate?: string; text?: string };

export function formatResults(results: ExaResult[]): string {
  if (!results.length) return 'No results.';
  return results.map((r, i) => `${i + 1}. ${r.title || r.url}${r.publishedDate ? ` (${r.publishedDate.slice(0, 10)})` : ''}\n   ${r.url}${r.text ? `\n   ${r.text.replace(/\s+/g, ' ').trim()}` : ''}`).join('\n');
}

export function webSearchTool(config: ResearchConfig) {
  // Read once: the runtime drops declared variables from the process after load, so no child process inherits the key.
  const apiKey = process.env.QUACK_EXA_API_KEY;
  const search = async (query: string, count: number): Promise<{ text: string; urls: string[] }> => {
    // Body reads are inside the try: a malformed or dropped body fails this query, not the batch.
    try {
      const res = await fetch(`${config.exaUrl ?? process.env.QUACK_EXA_URL ?? 'https://api.exa.ai'}/search`, {
        method: 'POST',
        headers: { 'x-api-key': apiKey!, 'content-type': 'application/json' },
        body: JSON.stringify({ query, numResults: count, contents: { text: { maxCharacters: 400 } } }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) return { text: `search failed: ${res.status} ${(await res.text()).slice(0, 200)}`, urls: [] };
      const results = ((await res.json()) as { results?: ExaResult[] }).results ?? [];
      return { text: formatResults(results), urls: results.map((r) => r.url) };
    } catch (err) {
      return { text: `search failed: ${(err as Error).message}`, urls: [] };
    }
  };
  const fetchNote = config.report === false ? 'Fetch a hit with web_fetch to read the full page.' : 'A hit may be linked; fetch it with web_fetch to cite it as a source.';
  return defineTool({
    name: 'web_search',
    description: `Search the web (Exa) for up to ${MAX_BATCH} queries at once; each gets titles, URLs, dates and a snippet per hit, or its own failure. ${fetchNote}`,
    parameters: obj({ queries: batch('Search queries'), count: opt(int({ minimum: 1, maximum: 20, description: 'Hits per query' })) }, { open: true }),
    replay: 'safe',
    async execute(args, api, ctx) {
      if (!apiKey) return error('web_search is not configured: QUACK_EXA_API_KEY is not set');
      const results = await mapLimit(args.queries, (q) => search(q, args.count ?? 8));
      // A rerun after a crash records nothing twice: a hit already found keeps its first time.
      await api.commit(async (tx) => {
        const doc = await tx.doc(SourcesDoc, ROOT_CONVERSATION_ID);
        const seen = new Set((doc.found ?? []).map((f) => f.url));
        const fresh = [...new Set(results.flatMap((r) => r.urls))].filter((url) => !seen.has(url));
        if (fresh.length) doc.found = [...(doc.found ?? []), ...fresh.map((url) => ({ url, at: api.now() }))];
      }, ctx);
      return { output: [{ type: 'text', text: results.map((r, i) => `## ${args.queries[i]}\n${r.text}`).join('\n\n') }] };
    },
  });
}
