import type { Nodes, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

/** The report as a GFM syntax tree: bare URLs become links, and code blocks and inline code are their own nodes. */
export const parse = (text: string): Root => fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

/** Every node of the tree, depth first. */
export function* nodes(n: Nodes): Generator<Nodes> {
  yield n;
  if ('children' in n) for (const c of n.children) yield* nodes(c);
}

/** Citation marks in report prose: fetched sources [sN] and cloned repo files [repo:owner/repo/path]. */
export const CITATION_MARK = /\s*\[(?:s\d+|repo:[^\]\s]+)\]/g;

/** A node's words with markup dropped, inline code kept in backticks; citation marks are the report's bookkeeping, not prose. */
export const plain = (n: Nodes): string => (n.type === 'inlineCode' ? `\`${n.value}\`` : 'value' in n ? n.value : 'children' in n ? n.children.map(plain).join('') : '').replace(CITATION_MARK, '');

/** The Markdown source of a node. */
export const source = (text: string, n: Nodes) => text.slice(n.position!.start.offset, n.position!.end.offset);
