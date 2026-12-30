import { badRequest, isPlainObject } from '@quack/sdk';

export type BrowserScrollDirection = 'down' | 'up' | 'bottom' | 'top';

export type BrowserAction =
  | { type: 'click'; selector: string }
  | { type: 'fill'; selector: string; value: string }
  | { type: 'select'; selector: string; value: string }
  | { type: 'press'; key: string; selector?: string }
  | { type: 'scroll'; direction?: BrowserScrollDirection; pixels?: number; selector?: string }
  | { type: 'wait'; ms?: number; selector?: string }
  | { type: 'extract'; selector: string };

export type Crawl4aiHookSpec =
  | { action: 'scroll_to_bottom'; params: { max_steps: number; delay_ms: number } }
  | { action: 'wait_for_timeout'; params: { timeout_ms: number } };

export const MAX_INTERACT_STEPS = 15;
export const MAX_WAIT_MS = 15_000;
export const MAX_SELECTOR_WAIT_MS = 10_000;
export const MAX_TOTAL_WAIT_MS = 25_000;
const MAX_SELECTOR_CHARS = 500;
const MAX_VALUE_CHARS = 10_000;
const MAX_KEY_CHARS = 64;
const MAX_SCROLL_PIXELS = 50_000;
const DEFAULT_SCROLL_PIXELS = 800;
const MAX_HOOK_SPECS = 10;
const SCROLL_HOOK_DELAY_MS = 250;
const VALID_DIRECTIONS = new Set<BrowserScrollDirection>(['down', 'up', 'bottom', 'top']);

const jsStr = (value: string): string =>
  JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function requireSelector(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw badRequest(`${label}: selector must be a non-empty string`);
  const selector = raw.trim();
  if (selector.length > MAX_SELECTOR_CHARS) throw badRequest(`${label}: selector exceeds ${MAX_SELECTOR_CHARS} chars`);
  return selector;
}

function optionalSelector(raw: unknown, label: string): string | undefined {
  return raw === undefined ? undefined : requireSelector(raw, label);
}

function requireText(raw: unknown, field: string, label: string, maxChars: number, allowEmpty: boolean): string {
  if (typeof raw !== 'string') throw badRequest(`${label}: ${field} must be a string`);
  const text = allowEmpty ? raw : raw.trim();
  if (!allowEmpty && !text) throw badRequest(`${label}: ${field} must be a non-empty string`);
  if (text.length > maxChars) throw badRequest(`${label}: ${field} exceeds ${maxChars} chars`);
  return text;
}

function parseBoundedNumber(raw: unknown, min: number, max: number, field: string, label: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
    throw badRequest(`${label}: ${field} must be a number between ${min} and ${max}`);
  }
  return Math.round(raw);
}

function parseScrollStep(step: Record<string, unknown>, label: string): Extract<BrowserAction, { type: 'scroll' }> {
  const direction = step.direction === undefined ? undefined : (step.direction as BrowserScrollDirection);
  if (direction !== undefined && (typeof direction !== 'string' || !VALID_DIRECTIONS.has(direction))) {
    throw badRequest(`${label}: scroll direction must be down, up, bottom, or top`);
  }
  const pixels = step.pixels === undefined ? undefined : parseBoundedNumber(step.pixels, 1, MAX_SCROLL_PIXELS, 'pixels', label);
  const selector = optionalSelector(step.selector, label);
  return { type: 'scroll', ...(direction !== undefined && { direction }), ...(pixels !== undefined && { pixels }), ...(selector !== undefined && { selector }) };
}

function parseWaitStep(step: Record<string, unknown>, label: string): Extract<BrowserAction, { type: 'wait' }> {
  const selector = optionalSelector(step.selector, label);
  const limit = selector !== undefined ? MAX_SELECTOR_WAIT_MS : MAX_WAIT_MS;
  const ms = step.ms === undefined ? undefined : parseBoundedNumber(step.ms, 0, limit, 'ms', label);
  if (ms === undefined && selector === undefined) throw badRequest(`${label}: wait requires "ms" or "selector"`);
  return { type: 'wait', ...(ms !== undefined && { ms }), ...(selector !== undefined && { selector }) };
}

const ACTION_PARSERS: Record<BrowserAction['type'], (step: Record<string, unknown>, label: string) => BrowserAction> = {
  click: (s, l) => ({ type: 'click', selector: requireSelector(s.selector, l) }),
  fill: (s, l) => ({ type: 'fill', selector: requireSelector(s.selector, l), value: requireText(s.value, 'value', l, MAX_VALUE_CHARS, true) }),
  select: (s, l) => ({ type: 'select', selector: requireSelector(s.selector, l), value: requireText(s.value, 'value', l, MAX_VALUE_CHARS, true) }),
  press: (s, l) => {
    const selector = optionalSelector(s.selector, l);
    return { type: 'press', key: requireText(s.key, 'key', l, MAX_KEY_CHARS, false), ...(selector !== undefined && { selector }) };
  },
  scroll: parseScrollStep,
  wait: parseWaitStep,
  extract: (s, l) => ({ type: 'extract', selector: requireSelector(s.selector, l) }),
};

/** Total worst-case wait time across all `wait` steps (selector waits default to `MAX_SELECTOR_WAIT_MS`). */
export function totalWaitMs(steps: readonly BrowserAction[]): number {
  return steps.reduce((sum, step) => (step.type === 'wait' ? sum + (step.ms ?? MAX_SELECTOR_WAIT_MS) : sum), 0);
}

/** Strictly validates an untrusted array of 1..15 typed `BrowserAction` steps. */
export function parseBrowserActions(raw: unknown): BrowserAction[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_INTERACT_STEPS) {
    throw badRequest(`steps must be an array of 1 to ${MAX_INTERACT_STEPS} actions`);
  }
  const parsed = raw.map((item, idx) => {
    const label = `steps[${idx}]`;
    if (!isPlainObject(item) || typeof item.type !== 'string') throw badRequest(`${label}: action must be an object with a string "type"`);
    const parser = Object.hasOwn(ACTION_PARSERS, item.type) ? ACTION_PARSERS[item.type as BrowserAction['type']] : undefined;
    if (!parser) throw badRequest(`${label}: unsupported action type "${item.type}"`);
    return parser(item, label);
  });
  if (totalWaitMs(parsed) > MAX_TOTAL_WAIT_MS) {
    throw badRequest(`total wait across steps exceeds ${MAX_TOTAL_WAIT_MS}ms limit`);
  }
  return parsed;
}

function compileScroll(action: Extract<BrowserAction, { type: 'scroll' }>): string {
  const dir = action.direction ?? 'down';
  const px = action.pixels ?? DEFAULT_SCROLL_PIXELS;
  if (action.selector !== undefined) {
    const sel = jsStr(action.selector);
    const op = dir === 'bottom' ? 'el.scrollTop = el.scrollHeight;' : dir === 'top' ? 'el.scrollTop = 0;' : `el.scrollBy(0, ${dir === 'up' ? -px : px});`;
    return `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("scroll: selector not found: " + ${sel}); ${op} })()`;
  }
  if (dir === 'bottom') return '(() => { window.scrollTo(0, document.body.scrollHeight); })()';
  if (dir === 'top') return '(() => { window.scrollTo(0, 0); })()';
  return `(() => { window.scrollBy(0, ${dir === 'up' ? -px : px}); })()`;
}

function compileWait(action: Extract<BrowserAction, { type: 'wait' }>): string {
  if (action.selector !== undefined) {
    const sel = jsStr(action.selector);
    const timeout = action.ms ?? MAX_SELECTOR_WAIT_MS;
    return `(async () => { const end = Date.now() + ${timeout}; while (!document.querySelector(${sel})) { if (Date.now() >= end) throw new Error("wait: timed out for " + ${sel}); await new Promise((r) => setTimeout(r, 100)); } })()`;
  }
  return `new Promise((r) => setTimeout(r, ${action.ms ?? 0}))`;
}

function compileClick(action: Extract<BrowserAction, { type: 'click' }>): string {
  const sel = jsStr(action.selector);
  return `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("click: selector not found: " + ${sel}); el.scrollIntoView({ block: "center", inline: "nearest" }); el.click(); })()`;
}

function compileFill(action: Extract<BrowserAction, { type: 'fill' }>): string {
  const sel = jsStr(action.selector);
  const val = jsStr(action.value);
  return `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("fill: selector not found: " + ${sel}); el.focus(); const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const set = Object.getOwnPropertyDescriptor(proto, "value")?.set; if (set) set.call(el, ${val}); else el.value = ${val}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); })()`;
}

function compileSelect(action: Extract<BrowserAction, { type: 'select' }>): string {
  const sel = jsStr(action.selector);
  const val = jsStr(action.value);
  return `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("select: selector not found: " + ${sel}); el.value = ${val}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); })()`;
}

function compilePress(action: Extract<BrowserAction, { type: 'press' }>): string {
  const key = jsStr(action.key);
  const targetExpr = action.selector !== undefined ? `document.querySelector(${jsStr(action.selector)})` : '(document.activeElement || document.body)';
  const missing = action.selector !== undefined ? `throw new Error("press: selector not found: " + ${jsStr(action.selector)});` : 'return;';
  return `(() => { const el = ${targetExpr}; if (!el) { ${missing} } if (el.focus) el.focus(); const ev = { key: ${key}, bubbles: true, cancelable: true }; el.dispatchEvent(new KeyboardEvent("keydown", ev)); el.dispatchEvent(new KeyboardEvent("keyup", ev)); if (${key} === "Enter" && el.form && el.form.requestSubmit) el.form.requestSubmit(); })()`;
}

function compileExtract(action: Extract<BrowserAction, { type: 'extract' }>): string {
  const sel = jsStr(action.selector);
  return `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("extract: selector not found: " + ${sel}); if (el !== document.body && el !== document.documentElement) document.body.replaceChildren(el.cloneNode(true)); })()`;
}

const ACTION_COMPILERS: { [K in BrowserAction['type']]: (action: Extract<BrowserAction, { type: K }>) => string } = {
  click: compileClick,
  fill: compileFill,
  select: compileSelect,
  press: compilePress,
  scroll: compileScroll,
  wait: compileWait,
  extract: compileExtract,
};

/** Compiles validated typed `BrowserAction` steps into safe, JSON-escaped JS snippets for Crawl4AI `/execute_js`. */
export function compileBrowserActions(steps: readonly BrowserAction[]): string[] {
  const validated = parseBrowserActions(steps);
  return validated.map((action) => ACTION_COMPILERS[action.type](action as never));
}

/** Converts pure bottom-scroll and timed-wait steps into Crawl4AI `/crawl` declarative hooks, or undefined if `/execute_js` is needed. */
export function compileCrawlHooks(steps: readonly BrowserAction[]): Crawl4aiHookSpec[] | undefined {
  const validated = parseBrowserActions(steps);
  if (validated.length > MAX_HOOK_SPECS) return undefined;
  const hooks: Crawl4aiHookSpec[] = [];
  for (const step of validated) {
    if (step.type === 'scroll' && step.direction === 'bottom' && step.selector === undefined && step.pixels === undefined) {
      hooks.push({ action: 'scroll_to_bottom', params: { max_steps: 1, delay_ms: SCROLL_HOOK_DELAY_MS } });
    } else if (step.type === 'wait' && step.selector === undefined && step.ms !== undefined) {
      hooks.push({ action: 'wait_for_timeout', params: { timeout_ms: Math.round(step.ms) } });
    } else {
      return undefined;
    }
  }
  return hooks;
}
