import type { RawCandidate } from './types.ts';

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, body: string) => {
    const low = body.toLowerCase();
    if (low in NAMED_ENTITIES) return NAMED_ENTITIES[low]!;
    if (low.startsWith('#x')) return String.fromCodePoint(parseInt(low.slice(2), 16));
    if (low.startsWith('#')) return String.fromCodePoint(parseInt(low.slice(1), 10));
    return full;
  });
}

function stripTags(html: string): string {
  const unwrapped = html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return decodeEntities(decodeEntities(unwrapped).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function tagText(block: string, tag: string): string | undefined {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tag}>`, 'i');
  const m = re.exec(block);
  if (!m) return undefined;
  const text = stripTags(m[1]!);
  return text || undefined;
}

function atomLink(block: string): string | undefined {
  const matches = [...block.matchAll(/<link\b([^>]*)\/?>/gi)];
  const preferred = matches.find((m) => /rel\s*=\s*["']alternate["']/i.test(m[1]!)) ?? matches[0];
  if (!preferred) return undefined;
  const href = /href\s*=\s*["']([^"']+)["']/i.exec(preferred[1]!);
  return href ? decodeEntities(href[1]!).trim() : undefined;
}

function parseIsoDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseRssItem(block: string): RawCandidate | undefined {
  const title = tagText(block, 'title');
  const link = tagText(block, 'link') ?? atomLink(block);
  if (!title || !link) return undefined;
  const guid = tagText(block, 'guid') ?? link;
  const summary = tagText(block, 'description') ?? tagText(block, 'encoded') ?? null;
  const author = tagText(block, 'creator') ?? tagText(block, 'author') ?? null;
  const publishedAt = parseIsoDate(tagText(block, 'pubDate') ?? tagText(block, 'date'));
  return {
    sourceItemId: guid,
    title,
    url: link,
    canonicalUrl: link,
    summary: summary ? summary.slice(0, 1200) : null,
    author,
    publishedAt,
  };
}

function parseAtomEntry(block: string): RawCandidate | undefined {
  const title = tagText(block, 'title');
  const link = atomLink(block) ?? tagText(block, 'id');
  if (!title || !link) return undefined;
  const id = tagText(block, 'id') ?? link;
  const summary = tagText(block, 'summary') ?? tagText(block, 'content') ?? null;
  const authorBlock = /<author\b[^>]*>([\s\S]*?)<\/author>/i.exec(block)?.[1];
  const author = (authorBlock ? tagText(authorBlock, 'name') : undefined) ?? tagText(block, 'author') ?? null;
  const publishedAt = parseIsoDate(tagText(block, 'published') ?? tagText(block, 'updated'));
  return {
    sourceItemId: id,
    title,
    url: link,
    canonicalUrl: link,
    summary: summary ? summary.slice(0, 1200) : null,
    author,
    publishedAt,
  };
}

/** Parses RSS 2.0 `<item>` or Atom `<entry>` XML documents into normalized candidates. */
export function parseFeedXml(xml: string, format: 'auto' | 'rss' | 'atom' = 'auto', maxItems = 100): RawCandidate[] {
  const trimmed = xml.trim();
  if (!trimmed.includes('<')) throw new Error('response is not XML');
  const isAtom = format === 'atom' || (format === 'auto' && /<feed\b/i.test(trimmed));
  const tag = isAtom ? 'entry' : 'item';
  const blocks = [...trimmed.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi'))];
  const out: RawCandidate[] = [];
  for (const m of blocks) {
    if (out.length >= maxItems) break;
    const item = isAtom ? parseAtomEntry(m[1]!) : parseRssItem(m[1]!);
    if (item) out.push(item);
  }
  return out;
}
