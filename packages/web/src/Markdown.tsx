import { visit } from 'unist-util-visit';
import type { Element, Root, RootContent, Text } from 'hast';
import { memo, useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cleanTrackingUrl, formatUrlChipLabel } from './paste.ts';

type HighlightFn = (lang: string, code: string) => Element['children'] | undefined;
let loadedHighlight: HighlightFn | undefined;
let highlightPromise: Promise<HighlightFn> | undefined;
const loadHighlight = () => (highlightPromise ??= import('./highlight.ts').then(
  (m) => (loadedHighlight = m.highlightCode),
  (err) => { highlightPromise = undefined; throw err; },
));
const HAS_FENCE = /^\s*(?:`{3,}|~{3,})/m;

const codeText = (node: Element): string => node.children.map((c) => (c.type === 'text' ? (c as Text).value : codeText(c as Element))).join('');

function createRehypeHighlight(hl: HighlightFn) {
  return function rehypeHighlight() {
    return (tree: Root) => {
      visit(tree, 'element', (node: Element, _i, parent) => {
        if (node.tagName !== 'code' || parent?.type !== 'element' || parent.tagName !== 'pre') return;
        const classes = Array.isArray(node.properties.className) ? node.properties.className.map(String) : [];
        const lang = classes.find((c) => c.startsWith('language-'))?.slice('language-'.length);
        if (!lang) return;
        const children = hl(lang, codeText(node));
        if (!children) return;
        node.properties.className = ['hljs', ...classes];
        node.children = children;
      });
    };
  };
}

const CITE = /\[(s\d+)\]/gi;

// "[S7]" source references become small chips.
function rehypeCitations() {
  return (tree: Root) => {
    visit(tree, 'text', (node: Text, index, parent) => {
      if (index === undefined || !parent || (parent as Element).tagName === 'code' || !CITE.test(node.value)) return;
      CITE.lastIndex = 0;
      const out: RootContent[] = [];
      let at = 0;
      for (const m of node.value.matchAll(CITE)) {
        if (m.index > at) out.push({ type: 'text', value: node.value.slice(at, m.index) });
        out.push({ type: 'element', tagName: 'span', properties: { className: ['cite'] }, children: [{ type: 'text', value: m[1]!.toUpperCase() }] });
        at = m.index + m[0].length;
      }
      if (at < node.value.length) out.push({ type: 'text', value: node.value.slice(at) });
      parent.children.splice(index, 1, ...out);
      return index + out.length;
    });
  };
}

function MarkdownLink({ href, children, ...rest }: React.ComponentProps<'a'>) {
  const bare = typeof href === 'string' && /^https?:\/\//i.test(href) && typeof children === 'string' && children.trim() === href.trim();
  if (!bare) return <a {...rest} href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
  const { url } = cleanTrackingUrl(href);
  return (
    <a {...rest} href={url} title={url} target="_blank" rel="noopener noreferrer" className="link-chip inline-flex max-w-full items-center gap-1 rounded-full border border-line-strong bg-soft px-2 py-0.5 align-baseline text-[12.5px] leading-snug text-ink no-underline hover:underline">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none opacity-75">
        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
      </svg>
      <span className="truncate">{formatUrlChipLabel(url)}</span>
    </a>
  );
}

const components = {
  a: MarkdownLink,
  table: (p: React.ComponentProps<'table'>) => (
    <div className="max-w-full overflow-x-auto"><table {...p} /></div>
  ),
};

const REMARK_PLUGINS = [remarkGfm];

// Memoized by text: a parse with highlighting is the costliest thing a row draws.
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const needsHl = HAS_FENCE.test(text);
  const [hl, setHl] = useState<HighlightFn | undefined>(() => loadedHighlight);
  useEffect(() => {
    if (!needsHl || hl) return;
    let active = true;
    void loadHighlight().then((fn) => { if (active) setHl(() => fn); }).catch(() => undefined);
    return () => { active = false; };
  }, [needsHl, hl]);
  const rehypePlugins = useMemo(
    () => (hl ? [createRehypeHighlight(hl), rehypeCitations] : [rehypeCitations]),
    [hl],
  );
  return (
    <div className="md min-w-0">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={rehypePlugins} components={components}>{text}</ReactMarkdown>
    </div>
  );
});

/** Model prose as markdown, cut to its first sentence behind More; `whole` shows it all. */
export function Blurb({ text, whole, className = 'text-[13px]' }: { text: string; whole?: boolean; className?: string }) {
  const [more, setMore] = useState(false);
  const first = /^[\s\S]+?(?<!\b(?:e\.g|i\.e))[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
  const long = !whole && first.length < text.length;
  return (
    <div className={`flex min-w-0 flex-col items-start gap-1 text-ink-2 [&_p]:m-0 ${className}`}>
      <Markdown text={long && !more ? first : text} />
      {long && <button type="button" onClick={() => setMore(!more)} className="min-h-11 min-w-11 cursor-pointer border-0 bg-transparent p-0 text-left text-[12.5px] text-link hover:underline lg:min-h-0 lg:min-w-0">{more ? 'Less' : 'More'}</button>}
    </div>
  );
}
