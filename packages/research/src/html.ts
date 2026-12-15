import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'HEAD', 'TITLE', 'TEMPLATE']);
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'BR', 'HR', 'LI', 'UL', 'OL', 'DL', 'DT', 'DD', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'TR', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'CAPTION', 'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION',
  'DETAILS', 'SUMMARY', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'NAV', 'MAIN', 'ADDRESS',
  'FORM', 'FIELDSET', 'LEGEND',
]);
const CELL_TAGS = new Set(['TD', 'TH']);
const BOILERPLATE_TAGS = new Set(['NAV', 'HEADER', 'FOOTER', 'ASIDE', 'DIALOG']);
const BOILERPLATE_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'dialog', 'alertdialog']);
const BOILERPLATE_ATTR = /(?:^|[\s_-])(?:cookie|consent|gdpr|banner|sidebar|navbar|nav|menu|footer|header|breadcrumb|related|promo|social|share|newsletter|popup|modal|advert|sponsor|onetrust|cmp)(?:$|[\s_-])/i;
const CONTENT_ATTR = /(?:^|[\s_-])(?:article|main|content|post|entry|body)(?:$|[\s_-])/i;

const MIN_READABILITY_CHARS = 120;
const MIN_READABILITY_RATIO = 0.4;

type Chunk = { kind: 'break' } | { kind: 'text' | 'pre'; value: string };

const normalizeText = (raw: string) => raw.replace(/[ \t\f\r\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const normalizeTitle = (raw: string) => raw.replace(/[ \t\f\r\n\u00a0]+/g, ' ').trim();

const HAS_HTML_ROOT = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\b[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<html\b/i;

function parseDocument(html: string): Document {
  if (HAS_HTML_ROOT.test(html)) return parseHTML(html).document;
  const stripped = html.replace(/^\s*<!doctype\b[^>]*>/i, '');
  return parseHTML(`<!doctype html><html><body>${stripped}</body></html>`).document;
}

function extractTitle(doc: Document): string {
  for (const el of doc.querySelectorAll('title')) {
    if (el.closest('svg')) continue;
    const text = normalizeTitle(el.textContent ?? '');
    if (text) return text;
  }
  return '';
}

function isBoilerplate(el: Element): boolean {
  if (BOILERPLATE_TAGS.has(el.tagName.toUpperCase())) return true;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return true;
  const role = (el.getAttribute('role') ?? '').trim().toLowerCase();
  if (BOILERPLATE_ROLES.has(role)) return true;
  const hint = `${el.id} ${el.getAttribute('class') ?? ''}`;
  return BOILERPLATE_ATTR.test(hint) && !CONTENT_ATTR.test(hint);
}

function collectPre(node: Node, out: string[]): void {
  if (node.nodeType === 3) {
    out.push(node.nodeValue ?? '');
    return;
  }
  if (node.nodeType !== 1) return;
  const tag = (node as Element).tagName.toUpperCase();
  if (SKIP_TAGS.has(tag)) return;
  if (tag === 'BR') {
    out.push('\n');
    return;
  }
  for (const child of node.childNodes) collectPre(child, out);
}

function preText(el: Element): string {
  const parts: string[] = [];
  for (const child of el.childNodes) collectPre(child, parts);
  return parts.join('').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/^\n+|\n+$/g, '');
}

function walkChildren(node: Node, chunks: Chunk[], skipBoilerplate: boolean): void {
  for (const child of node.childNodes) walkNode(child, chunks, skipBoilerplate);
}

function walkNode(node: Node, chunks: Chunk[], skipBoilerplate: boolean): void {
  if (node.nodeType === 3) {
    chunks.push({ kind: 'text', value: node.nodeValue ?? '' });
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (SKIP_TAGS.has(tag) || (skipBoilerplate && isBoilerplate(el))) return;
  if (tag === 'PRE') {
    chunks.push({ kind: 'break' }, { kind: 'pre', value: preText(el) }, { kind: 'break' });
    return;
  }
  if (tag === 'BR' || tag === 'HR') {
    chunks.push({ kind: 'break' });
    return;
  }
  if (CELL_TAGS.has(tag)) {
    chunks.push({ kind: 'text', value: ' ' });
    walkChildren(el, chunks, skipBoilerplate);
    chunks.push({ kind: 'text', value: ' ' });
    return;
  }
  if (BLOCK_TAGS.has(tag)) {
    chunks.push({ kind: 'break' });
    walkChildren(el, chunks, skipBoilerplate);
    chunks.push({ kind: 'break' });
    return;
  }
  walkChildren(el, chunks, skipBoilerplate);
}

function domToText(root: Node | null, skipBoilerplate = false): string {
  if (!root) return '';
  const chunks: Chunk[] = [];
  walkChildren(root, chunks, skipBoilerplate);
  const lines: string[] = [];
  let buf = '';
  const flush = () => {
    const s = normalizeText(buf);
    buf = '';
    if (s) lines.push(s);
  };
  for (const chunk of chunks) {
    if (chunk.kind === 'text') {
      buf += chunk.value;
    } else if (chunk.kind === 'pre') {
      flush();
      if (chunk.value) lines.push(chunk.value);
    } else {
      flush();
    }
  }
  flush();
  return lines.join('\n');
}

function attachBaseUrl(doc: Document, url?: string): void {
  if (!url || !URL.canParse(url)) return;
  if (!doc.querySelector('base[href]')) {
    const base = doc.createElement('base');
    base.setAttribute('href', url);
    (doc.head ?? doc.documentElement)?.prepend(base);
  }
  Object.defineProperty(doc, 'documentURI', { value: url, configurable: true });
}

function extractReadability(doc: Document, url?: string): { title: string; text: string } | null {
  try {
    const cloned = doc.cloneNode(true) as Document;
    attachBaseUrl(cloned, url);
    const article = new Readability<Node>(cloned, { serializer: (node) => node }).parse();
    if (!article?.content) return null;
    const text = domToText(article.content);
    const title = normalizeTitle(article.title ?? '');
    return { title, text };
  } catch {
    return null;
  }
}

/** Extracts readable plain text from HTML using Readability, falling back to full DOM text on fragments or low-yield pages. */
export function htmlToText(html: string, url?: string): string {
  if (!html.trim()) return '';
  const doc = parseDocument(html);
  const root = doc.body?.textContent?.trim() ? doc.body : doc.documentElement;
  const fallback = domToText(root);
  const docTitle = extractTitle(doc);
  const contentLen = domToText(root, true).length || fallback.length;
  const article = extractReadability(doc, url);
  const useArticle = article !== null && article.text.length >= MIN_READABILITY_CHARS && article.text.length >= contentLen * MIN_READABILITY_RATIO;
  const title = useArticle ? (article.title || docTitle) : docTitle;
  const text = useArticle ? article.text : fallback;
  return title && text ? `${title}\n\n${text}` : title || text;
}
