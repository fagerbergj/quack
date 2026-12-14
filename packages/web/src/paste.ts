import { useCallback, useState, type ClipboardEvent, type KeyboardEvent } from 'react';

export type PastedLink = { id: string; url: string; label: string; stripped: number };
export type PastedBlock = { id: string; text: string; lines: number };

const LARGE_LINES = 5;
const LARGE_CHARS = 400;

const TRACKING_PREFIXES = ['utm_', 'mc_', 'mkt_', 'oly_', 'vero_', 'hsa_', 'pk_', 'mtm_', 'pf_rd_', 'pd_rd_'];
const TRACKING_EXACT = new Set([
  'fbclid', 'gclid', 'gbraid', 'wbraid', 'gclsrc', 'dclid', 'msclkid', 'ttclid', 'twclid', 'yclid',
  'icid', 'li_fat_id', 'igshid', 'igsh', 'epik', 'rb_clickid', 'wickedid', 'srsltid', 'rdt_cid',
  '_hsenc', '_hsmi', 'hsctatracking', 'spm', 'guccounter', 'guce_referrer', 'guce_referrer_sig',
  'ocid', 'ncid', 'cmpid', 'ref_src', 'ref_url', 'share_id', 'at_medium', 'at_campaign',
  'sc_channel', 'sc_campaign', 'sc_content', 'sc_medium', 'sc_outcome', 'sc_geo', 'sc_country',
]);

// Host-specific tracking parameters that are safe to drop only on those domains.
const HOST_TRACKING: Array<[RegExp, ReadonlySet<string>]> = [
  [/(?:^|\.)(?:youtube\.com|youtu\.be)$/i, new Set(['si', 'feature', 'pp'])],
  [/(?:^|\.)spotify\.com$/i, new Set(['si', 'nd', 'dlsi'])],
  [/(?:^|\.)(?:x\.com|twitter\.com)$/i, new Set(['s', 't'])],
  [/(?:^|\.)amazon\.[a-z.]+$/i, new Set(['ref', 'ref_', 'qid', 'sr', 'sprefix', 'dib', 'dib_tag', 'psc', 'tag', 'linkcode', 'camp', 'creative', 'th'])],
  [/(?:^|\.)reddit\.com$/i, new Set(['rdt', 'share_id', 'context'])],
];

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>()"'`]+/gi;
const TRAILING_PUNCT = /[.,;:!?)]+$/;

let nextPasteId = 0;
const makeId = () => `p-${++nextPasteId}`;

function isTrackingParam(host: string, key: string): boolean {
  const k = key.toLowerCase();
  if (TRACKING_EXACT.has(k) || TRACKING_PREFIXES.some((p) => k.startsWith(p))) return true;
  return HOST_TRACKING.some(([re, set]) => re.test(host) && set.has(k));
}

/** Strips known tracking query parameters from an HTTP(S) URL; returns the original string if invalid. */
export function cleanTrackingUrl(raw: string): { url: string; stripped: number } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { url: raw, stripped: 0 };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { url: raw, stripped: 0 };
  const host = parsed.hostname;
  const keep: Array<[string, string]> = [];
  let stripped = 0;
  for (const [k, v] of parsed.searchParams) {
    if (isTrackingParam(host, k)) stripped += 1;
    else keep.push([k, v]);
  }
  if (stripped === 0) return { url: parsed.href, stripped: 0 };
  parsed.search = '';
  for (const [k, v] of keep) parsed.searchParams.append(k, v);
  return { url: parsed.href, stripped };
}

/** Strips tracking parameters from every HTTP(S) URL embedded inside arbitrary text. */
export function cleanTrackingUrlsInText(text: string): string {
  return text.replace(URL_IN_TEXT, (token) => {
    const trailing = TRAILING_PUNCT.exec(token)?.[0] ?? '';
    const core = trailing ? token.slice(0, -trailing.length) : token;
    const cleaned = cleanTrackingUrl(core);
    return cleaned.stripped > 0 ? `${cleaned.url}${trailing}` : token;
  });
}

/** Formats an HTTP(S) URL into a compact, readable chip label (host + trimmed path/query). */
export function formatUrlChipLabel(raw: string, maxLen = 44): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
  }
  const host = parsed.hostname.replace(/^www\./i, '');
  const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  const full = `${host}${path}${parsed.search}`;
  return full.length > maxLen ? `${full.slice(0, maxLen - 1)}…` : full;
}

/** Parses a standalone pasted HTTP(S) URL, or returns undefined if the text has multiple words or is not a URL. */
export function parseStandaloneUrl(raw: string): { url: string; label: string; stripped: number } | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || !/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  } catch {
    return undefined;
  }
  const cleaned = cleanTrackingUrl(trimmed);
  return { url: cleaned.url, label: formatUrlChipLabel(cleaned.url), stripped: cleaned.stripped };
}

export const countLines = (text: string): number => {
  if (!text) return 0;
  return text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').length;
};
export const isLargePaste = (text: string): boolean => countLines(text) >= LARGE_LINES || text.length >= LARGE_CHARS;

export function pastedBlockLabel(block: Pick<PastedBlock, 'text' | 'lines'>): string {
  return block.lines > 1 ? `[${block.lines} lines pasted]` : `[1 line · ${block.text.length} chars pasted]`;
}

/** Joins typed text, pasted text blocks, and cleaned link URLs into the outgoing message string. */
export function composeDraft(input: string, links: readonly PastedLink[], blocks: readonly PastedBlock[]): string {
  const parts: string[] = [];
  if (input.trim()) parts.push(input.trim());
  for (const b of blocks) if (b.text.trim()) parts.push(b.text.trimEnd());
  if (links.length) parts.push(links.map((l) => l.url).join('\n'));
  return parts.join('\n\n');
}

/** Manages pasted link chips and collapsible large-text blocks alongside a composer textarea. */
export function usePaste() {
  const [links, setLinks] = useState<PastedLink[]>([]);
  const [blocks, setBlocks] = useState<PastedBlock[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const handlePaste = useCallback((e: ClipboardEvent<HTMLTextAreaElement>, value: string, setValue: (v: string) => void): boolean => {
    const files = [...e.clipboardData.files];
    if (files.some((f) => f.type.startsWith('image/'))) return false;
    const raw = e.clipboardData.getData('text/plain');
    if (!raw) return false;

    const standalone = parseStandaloneUrl(raw);
    if (standalone) {
      e.preventDefault();
      setLinks((prev) => (prev.some((l) => l.url === standalone.url) ? prev : [...prev, { id: makeId(), ...standalone }]));
      return true;
    }

    const cleaned = cleanTrackingUrlsInText(raw);
    if (isLargePaste(cleaned)) {
      e.preventDefault();
      const id = makeId();
      setBlocks((prev) => [...prev, { id, text: cleaned, lines: countLines(cleaned) }]);
      return true;
    }

    if (cleaned !== raw) {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart ?? value.length;
      const end = el.selectionEnd ?? start;
      setValue(`${value.slice(0, start)}${cleaned}${value.slice(end)}`);
      const caret = start + cleaned.length;
      queueMicrotask(() => el.isConnected && el.setSelectionRange(caret, caret));
      return true;
    }
    return false;
  }, []);

  // Ctrl+X with no active text selection toggles expanding/collapsing the newest pasted block (preserving OS Cut when text is selected).
  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!blocks.length || e.nativeEvent.isComposing) return false;
    if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'x') return false;
    const el = e.currentTarget;
    if ((el.selectionStart ?? 0) !== (el.selectionEnd ?? 0)) return false;
    e.preventDefault();
    setExpandedId((cur) => (cur ? null : blocks.at(-1)!.id));
    return true;
  }, [blocks]);

  const removeLink = useCallback((id: string) => setLinks((prev) => prev.filter((l) => l.id !== id)), []);
  const removeBlock = useCallback((id: string) => {
    setBlocks((prev) => prev.filter((b) => b.id !== id));
    setExpandedId((cur) => (cur === id ? null : cur));
  }, []);
  const updateBlock = useCallback((id: string, text: string) => {
    setBlocks((prev) => prev.map((b) => (b.id === id ? { ...b, text, lines: countLines(text) } : b)));
  }, []);
  const pruneEmpty = useCallback((id: string) => {
    setBlocks((prev) => prev.filter((b) => b.id !== id || b.text.trim().length > 0));
  }, []);
  const toggleExpand = useCallback((id: string) => {
    setExpandedId((cur) => {
      if (cur) pruneEmpty(cur);
      return cur === id ? null : id;
    });
  }, [pruneEmpty]);
  const clear = useCallback(() => {
    setLinks([]);
    setBlocks([]);
    setExpandedId(null);
  }, []);

  return {
    links,
    blocks,
    expandedId,
    hasItems: links.length > 0 || blocks.length > 0,
    handlePaste,
    handleKeyDown,
    removeLink,
    removeBlock,
    updateBlock,
    pruneEmpty,
    toggleExpand,
    clear,
  };
}

export type PasteState = ReturnType<typeof usePaste>;
