import type { CodeResult, Declaration, Rubric } from '@quack/judge';
import type { EvalAdapter } from '@quack/sdk';
import { MOCKUP_KIND, validateMockupHtml } from './spec.ts';

const LANDMARK_RE = /\bdata-mockup-id\s*=\s*["']([^"']+)["']/gi;
const MALLARD_VAR_RE = /--color-(?:canvas|surface|soft|ink|muted|line|accent)\b/;
const DARK_THEME_RE = /\[data-theme\s*=\s*["']dark["']\]/;

function checkValidHtml(content: string): CodeResult {
  const problems = validateMockupHtml(content);
  return problems.length ? { met: 0, detail: problems.join('; ') } : { met: 1 };
}

function checkLandmarks(content: string): CodeResult {
  const ids = new Set<string>();
  for (const m of content.matchAll(LANDMARK_RE)) {
    const id = m[1]?.trim();
    if (id) ids.add(id);
  }
  return ids.size >= 2
    ? { met: 1 }
    : { met: 0, detail: `found ${ids.size} distinct data-mockup-id landmarks; expected at least 2` };
}

function checkThemeTokens(content: string): CodeResult {
  const hasVars = MALLARD_VAR_RE.test(content);
  const hasDark = DARK_THEME_RE.test(content);
  if (hasVars && hasDark) return { met: 1 };
  const missing = [...(!hasVars ? ['Mallard --color-* CSS variables'] : []), ...(!hasDark ? ['[data-theme="dark"] support'] : [])];
  return { met: hasVars || hasDark ? 0.5 : 0, detail: `missing ${missing.join(' and ')}` };
}

export const mockupDeclaration: Declaration = {
  scopes: { mockup: { split: { name: 'whole', from: 'mockup' }, piece: 'mockup' } },
  checks: {},
};

export const mockupRubric: Rubric = {
  name: 'mockups.html',
  version: 1,
  threshold: 0.8,
  criteria: [
    {
      id: 'structure',
      checks: [
        { id: 'valid_html', label: 'Valid self-contained HTML5 mockup', weight: 'gate', code: checkValidHtml },
        { id: 'landmarks_tagged', label: 'Major landmarks carry data-mockup-id anchors', weight: 'gate', code: checkLandmarks },
        { id: 'mallard_theme_tokens', label: 'Uses Mallard CSS variables with dark theme support', weight: 1, code: checkThemeTokens },
      ],
    },
  ],
};

export const mockupEvalAdapter: EvalAdapter = {
  kind: MOCKUP_KIND,
  judge: {
    rubric: mockupRubric,
    declaration: mockupDeclaration,
    inputs: async (_session, content) => ({ mockup: content }),
  },
};
