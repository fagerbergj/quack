export const MOCKUP_KIND = 'mockup.html';
export const MOCKUP_PATH = 'artifacts/mockup.html';

const MAX_MOCKUP_BYTES = 200 * 1024;
const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const BODY_RE = /<body[^>]*>([\s\S]*?)<\/body>/i;
const META_DESC_RE = /<meta\s+[^>]*name\s*=\s*["']description["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*>/i;
const META_DESC_REV_RE = /<meta\s+[^>]*content\s*=\s*["']([^"']+)["'][^>]*name\s*=\s*["']description["'][^>]*>/i;
const EXTERNAL_SCRIPT_RE = /<script\b[^>]*\bsrc\s*=\s*["']\s*(?:https?:|\/\/)/i;
const EXTERNAL_LINK_RE = /<link\b[^>]*\bhref\s*=\s*["']\s*(?:https?:|\/\/)/i;
const EXTERNAL_IMPORT_RE = /@import\s+(?:url\(\s*)?["']?\s*(?:https?:|\/\/)/i;
const EMBED_TAG_RE = /<\s*(?:iframe|object|embed)\b/i;
const JS_URL_RE = /\b(?:href|src|action)\s*=\s*["']\s*javascript:/i;

export type MockupMeta = {
  title: string;
  description?: string;
};

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Extracts title and optional meta description from a self-contained HTML mockup. */
export function parseMockupMeta(html: string): MockupMeta {
  const titleMatch = TITLE_RE.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1] ?? '') : '';
  const descMatch = META_DESC_RE.exec(html) ?? META_DESC_REV_RE.exec(html);
  const description = descMatch?.[1] ? decodeEntities(descMatch[1]) : undefined;
  return { title, ...(description && { description }) };
}

/** One-line summary stored on the sealed mockup version. */
export function summarizeMockup(html: string): string {
  const { title, description } = parseMockupMeta(html);
  if (title && description) return `${title} — ${description}`;
  return title || description || 'UI mockup';
}

/** Validates a self-contained HTML mockup and returns every problem in one pass. */
export function validateMockupHtml(html: string): string[] {
  const problems: string[] = [];
  if (!html.trim()) return ['mockup HTML is empty'];
  if (Buffer.byteLength(html, 'utf8') > MAX_MOCKUP_BYTES) {
    problems.push(`mockup HTML exceeds the ${MAX_MOCKUP_BYTES / 1024} KB limit`);
  }
  const { title } = parseMockupMeta(html);
  if (!title) problems.push('include a non-empty <title> element naming the screen or flow');
  const body = BODY_RE.exec(html)?.[1]?.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, '').trim() ?? '';
  if (body.length < 10) problems.push('include a <body> with visible UI content (not an empty shell)');
  if (EXTERNAL_SCRIPT_RE.test(html)) problems.push('external <script src="..."> URLs are disallowed; inline any small interactive JS');
  if (EXTERNAL_LINK_RE.test(html) || EXTERNAL_IMPORT_RE.test(html)) {
    problems.push('external stylesheet/font URLs (<link href="http..."> or @import) are disallowed; inline CSS and use the injected Mallard tokens');
  }
  if (EMBED_TAG_RE.test(html)) problems.push('nested <iframe>, <object>, and <embed> tags are disallowed');
  if (JS_URL_RE.test(html)) problems.push('javascript: URLs in href/src/action attributes are disallowed');
  return problems;
}
