import { useEffect, useMemo, useRef, useState } from 'react';

export type ViewportMode = 'desktop' | 'tablet' | 'mobile';
export type ThemeMode = 'light' | 'dark';

export type PickedElement = {
  anchor: string;
  label: string;
  snippet?: string;
};

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`;

const MALLARD_TOKENS_CSS = `<style data-quack-studio-tokens>
:root { color-scheme: light dark; }
:root[data-theme='light'] { color-scheme: light; }
:root[data-theme='dark'] { color-scheme: dark; }
:root {
  --color-canvas: light-dark(#fcfdfc, #0b0f0e);
  --color-surface: light-dark(#ffffff, #121816);
  --color-soft: light-dark(#f3f6f4, #182120);
  --color-line: light-dark(#e4e9e6, #222c29);
  --color-line-strong: light-dark(#d3dbd7, #2f3a36);
  --color-ink: light-dark(#0f1513, #e8eeeb);
  --color-ink-2: light-dark(#36413c, #bfc9c4);
  --color-muted: light-dark(#66726d, #8a9590);
  --color-on-ink: light-dark(#ffffff, #0f1513);
  --color-accent: #1f7a63;
  --color-accent-ink: light-dark(#17614f, #6fd1b0);
  --color-info: light-dark(#3446a0, #b4bdff);
  --color-info-bg: light-dark(#ecefff, #1e2347);
  --color-success: light-dark(#2f6e1c, #97d77a);
  --color-success-bg: light-dark(#ecf6e4, #18260f);
  --color-warning: light-dark(#8a5a00, #e8b85a);
  --color-warning-bg: light-dark(#fbf2dc, #2a2414);
  --color-danger: light-dark(#b42318, #ff8f85);
  --color-danger-bg: light-dark(#fdecec, #2e1616);
  --color-link: light-dark(#2f5fb3, #8fb3ff);
  --color-shade: light-dark(rgb(15 21 19 / 0.18), rgb(0 0 0 / 0.55));
  --color-shade-soft: light-dark(rgb(15 21 19 / 0.05), rgb(255 255 255 / 0.06));
  --shadow-card: 0 1px 2px var(--color-shade-soft);
  --shadow-thumb: 0 1px 2px var(--color-shade);
  --shadow-lift: 0 8px 24px -10px var(--color-shade);
  --font-mono: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-font-smoothing: antialiased; }
body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, 'SF Pro Text', 'Segoe UI', Inter, sans-serif; background: var(--color-canvas); color: var(--color-ink); }
.quack-pick-hover { outline: 2px solid var(--color-accent) !important; outline-offset: 2px !important; cursor: crosshair !important; }
</style>`;

const BRIDGE_SCRIPT = `<script data-quack-studio-bridge>
(() => {
  let commentMode = false;
  let hovered = null;
  const clearHover = () => { if (hovered) { hovered.classList.remove('quack-pick-hover'); hovered = null; } };
  const describe = (el) => {
    const anchored = el.closest('[data-mockup-id],[id]') || el;
    const mid = anchored.getAttribute && anchored.getAttribute('data-mockup-id');
    const id = anchored.id;
    const tag = (anchored.tagName || 'element').toLowerCase();
    const text = (anchored.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 64);
    const anchor = mid ? '[data-mockup-id="' + mid + '"]' : id ? '#' + id : tag + (text ? ': ' + text.slice(0, 28) : '');
    const label = mid || id || (text ? tag + ' "' + text.slice(0, 28) + '"' : tag);
    return { target: anchored, anchor, label, snippet: text || undefined };
  };
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.type !== 'quack-mockup-control') return;
    if (d.theme === 'light' || d.theme === 'dark') document.documentElement.dataset.theme = d.theme;
    if (typeof d.commentMode === 'boolean') { commentMode = d.commentMode; if (!commentMode) clearHover(); }
  });
  document.addEventListener('mouseover', (e) => {
    if (!commentMode || !(e.target instanceof Element)) return;
    const { target } = describe(e.target);
    if (target === hovered) return;
    clearHover();
    hovered = target;
    hovered.classList.add('quack-pick-hover');
  }, true);
  document.addEventListener('mouseout', () => { if (commentMode) clearHover(); }, true);
  document.addEventListener('click', (e) => {
    if (!commentMode || !(e.target instanceof Element)) return;
    e.preventDefault();
    e.stopPropagation();
    const { anchor, label, snippet } = describe(e.target);
    window.parent.postMessage({ type: 'quack-mockup-pick', anchor, label, snippet }, '*');
  }, true);
})();
</script>`;

/** Wraps raw mockup HTML with a strict CSP, Mallard light/dark tokens, and the sandboxed Studio postMessage bridge. */
export function buildPreviewDoc(html: string, theme: ThemeMode): string {
  const headInject = `${CSP_META}\n${MALLARD_TOKENS_CSS}`;
  let out = html;
  if (/<html\b[^>]*>/i.test(out)) {
    out = out.replace(/<html\b([^>]*)>/i, (m, attrs: string) =>
      /\bdata-theme\s*=/i.test(attrs) ? m : `<html${attrs} data-theme="${theme}">`,
    );
  } else {
    out = `<!doctype html><html data-theme="${theme}"><head>${headInject}</head><body>${out}${BRIDGE_SCRIPT}</body></html>`;
    return out;
  }
  if (/<head\b[^>]*>/i.test(out)) out = out.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInject}`);
  else out = out.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${headInject}</head>`);
  if (/<\/body>/i.test(out)) out = out.replace(/<\/body>/i, () => `${BRIDGE_SCRIPT}\n</body>`);
  else out = `${out}\n${BRIDGE_SCRIPT}`;
  return out;
}

const FRAME_BOX: Record<ViewportMode, string> = {
  desktop: 'w-full',
  tablet: 'mx-auto w-full max-w-[768px] rounded-2xl border border-line-strong shadow-card',
  mobile: 'mx-auto w-full max-w-[390px] rounded-[28px] border-4 border-line-strong shadow-lift',
};

/** Sandboxed iframe preview with responsive viewport framing, live Light/Dark sync, and click-to-comment picking. */
export function MockupFrame({
  html,
  title,
  viewport = 'desktop',
  theme = 'light',
  commentMode = false,
  onPick,
  minHeight = 560,
}: {
  html: string;
  title: string;
  viewport?: ViewportMode;
  theme?: ThemeMode;
  commentMode?: boolean;
  onPick?: (picked: PickedElement) => void;
  minHeight?: number;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [initialTheme] = useState<ThemeMode>(theme);
  const srcDoc = useMemo(() => buildPreviewDoc(html, initialTheme), [html, initialTheme]);

  const syncFrame = () => {
    iframeRef.current?.contentWindow?.postMessage({ type: 'quack-mockup-control', theme, commentMode }, '*');
  };

  useEffect(syncFrame, [theme, commentMode, srcDoc]);

  useEffect(() => {
    if (!onPick) return;
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return;
      const d = e.data as { type?: unknown; anchor?: unknown; label?: unknown; snippet?: unknown } | null;
      if (!d || d.type !== 'quack-mockup-pick' || typeof d.anchor !== 'string') return;
      onPick({
        anchor: d.anchor,
        label: typeof d.label === 'string' ? d.label : d.anchor,
        snippet: typeof d.snippet === 'string' ? d.snippet : undefined,
      });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onPick]);

  return (
    <div className={`flex h-full min-w-0 flex-col overflow-hidden bg-surface transition-all ${FRAME_BOX[viewport]}`}>
      <iframe
        ref={iframeRef}
        title={title}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        onLoad={syncFrame}
        style={{ minHeight }}
        className="block h-full w-full flex-1 border-0 bg-canvas"
      />
    </div>
  );
}
