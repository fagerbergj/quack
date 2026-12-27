// Shared SourceFile parse cache so sloplint, cycles, tangles and dupl parse each file at most once per run.
import ts from 'typescript-compiler';

const cache = new Map<string, { text: string; sf: ts.SourceFile }>();

/** Returns a cached TypeScript AST for `path` matching `text`, reparsing only when content changes. */
export function parseSource(path: string, text: string): ts.SourceFile {
  const hit = cache.get(path);
  if (hit?.text === text) return hit.sf;
  const kind = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
  cache.set(path, { text, sf });
  return sf;
}
