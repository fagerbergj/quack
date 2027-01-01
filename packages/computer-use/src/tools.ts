import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { defineExtension, defineTool, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { arr, bool, int, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appEndpoint, artifactsExtension, deferTools } from '@quack/sdk';
import { playtestReportKind } from './report.ts';
import type {
  ComputerActionResult,
  ComputerCloseAllResult,
  ComputerCloseResult,
  ComputerDomHintsResponse,
  ComputerLogs,
  ComputerOpenResult,
  ComputerRecentErrors,
  ComputerScreenshot,
  ComputerScreenshotResponse,
  ComputerSessionSummary,
  ComputerSessionsResponse,
  DomHintElement,
} from './types.ts';

export type ComputerUseToolOptions = {
  endpoint?: { url: string; token: string };
  fetch?: typeof fetch;
  deferred?: boolean;
};

const ACTION_TYPES = [
  'click', 'double_click', 'right_click', 'move', 'pointer_down', 'pointer_up',
  'drag', 'hold', 'scroll', 'type', 'press', 'key_hold', 'wait', 'navigate', 'reload',
] as const;

const actionItemSchema = obj({
  type: oneOf(ACTION_TYPES, { description: 'Action type to perform' }),
  x: opt(num({ minimum: 0, description: 'Viewport X coordinate in pixels' })),
  y: opt(num({ minimum: 0, description: 'Viewport Y coordinate in pixels' })),
  button: opt(oneOf(['left', 'right', 'middle'] as const, { description: 'Mouse button (default: left)' })),
  fromX: opt(num({ minimum: 0, description: 'Drag start X coordinate' })),
  fromY: opt(num({ minimum: 0, description: 'Drag start Y coordinate' })),
  toX: opt(num({ minimum: 0, description: 'Drag end X coordinate' })),
  toY: opt(num({ minimum: 0, description: 'Drag end Y coordinate' })),
  steps: opt(int({ minimum: 1, maximum: 100, description: 'Intermediate drag steps for smooth canvas/card drags' })),
  durationMs: opt(int({ minimum: 1, maximum: 15_000, description: 'Hold or drag duration in milliseconds' })),
  deltaX: opt(num({ description: 'Horizontal scroll delta in pixels' })),
  deltaY: opt(num({ description: 'Vertical scroll delta in pixels' })),
  text: opt(str({ minLength: 1, description: 'Text to type' })),
  delayMs: opt(int({ minimum: 0, maximum: 1_000, description: 'Optional per-character typing delay in ms' })),
  key: opt(str({ minLength: 1, description: 'Key name (e.g. "Space", "ArrowRight", "Enter", "KeyW", or Android "Back", "Home", "Recents", "KEYCODE_*")' })),
  ms: opt(int({ minimum: 0, maximum: 30_000, description: 'Wait duration in ms' })),
  url: opt(str({ minLength: 1, description: 'Target http(s) URL (or android://<package>[/<activity>] on Android) for navigate action' })),
}, { open: true });

const openParams = obj({
  id: opt(str({ minLength: 1, description: 'Optional named session ID (e.g. "player-1", "nightsout-1"); reopens if reused' })),
  driver: opt(oneOf(['browser', 'android'] as const, { description: 'Target driver ("browser" for Playwright web or "android" for Android ADB emulator; auto-detected for android:// or package)' })),
  device: opt(str({ minLength: 1, description: 'Optional Android device profile name (e.g. "target" for targetSdk API 36 or "min" for minSdk API 24; defaults to "target")' })),
  url: opt(str({ minLength: 1, description: 'Allowed http(s) URL for browser, or android://<package>[/<activity>] for Android (optional when package is set)' })),
  package: opt(str({ minLength: 1, description: 'Android application package name (e.g. "com.wit.jasonfagerberg.nightsout")' })),
  activity: opt(str({ minLength: 1, description: 'Optional Android activity to launch (e.g. ".main.MainActivity")' })),
  apkUrl: opt(str({ minLength: 1, description: 'Optional allowed http(s) URL of an APK to install before launching on Android' })),
  apkPath: opt(str({ minLength: 1, description: 'Optional local APK filename inside the Android runner /apks volume to install before launching' })),
  clearData: opt(bool({ description: 'Android only: clear app data (pm clear) before launching' })),
  preset: opt(oneOf(['desktop', 'mobile'] as const, { description: 'Viewport preset: desktop (1280x720) or mobile (390x844 touch)' })),
  width: opt(int({ minimum: 200, maximum: 3840, description: 'Optional explicit viewport width in pixels' })),
  height: opt(int({ minimum: 200, maximum: 2160, description: 'Optional explicit viewport height in pixels' })),
  colorScheme: opt(oneOf(['light', 'dark'] as const, { description: 'Preferred color scheme' })),
  hasTouch: opt(bool({ description: 'Enable touch input emulation' })),
  grid: opt(bool({ description: 'Draw a translucent pixel coordinate grid overlay on screenshots for vision accuracy' })),
  gridStep: opt(int({ minimum: 20, maximum: 500, description: 'Grid spacing in pixels (default 100)' })),
  waitMs: opt(int({ minimum: 0, maximum: 30_000, description: 'Optional initial settle wait in ms after navigation' })),
  format: opt(oneOf(['jpeg', 'png'] as const, { description: 'Screenshot image format (default jpeg)' })),
}, { open: true });

const actionParams = obj({
  id: str({ minLength: 1, description: 'Active session ID' }),
  actions: opt(arr(actionItemSchema, { minItems: 1, maxItems: 20, description: 'Ordered list of 1-20 actions to execute' })),
  type: opt(oneOf(ACTION_TYPES, { description: 'Single-action shorthand type when omitting actions[]' })),
  x: opt(num({ minimum: 0 })),
  y: opt(num({ minimum: 0 })),
  button: opt(oneOf(['left', 'right', 'middle'] as const)),
  fromX: opt(num({ minimum: 0 })),
  fromY: opt(num({ minimum: 0 })),
  toX: opt(num({ minimum: 0 })),
  toY: opt(num({ minimum: 0 })),
  steps: opt(int({ minimum: 1, maximum: 100 })),
  durationMs: opt(int({ minimum: 1, maximum: 15_000 })),
  deltaX: opt(num()),
  deltaY: opt(num()),
  text: opt(str({ minLength: 1 })),
  delayMs: opt(int({ minimum: 0, maximum: 1_000 })),
  key: opt(str({ minLength: 1 })),
  ms: opt(int({ minimum: 0, maximum: 30_000 })),
  url: opt(str({ minLength: 1 })),
  waitAfterMs: opt(int({ minimum: 0, maximum: 30_000, description: 'Optional settle wait in ms after actions complete' })),
  grid: opt(bool({ description: 'Draw coordinate grid overlay on the returned screenshot' })),
  gridStep: opt(int({ minimum: 20, maximum: 500 })),
  format: opt(oneOf(['jpeg', 'png'] as const)),
}, { open: true });

const screenshotParams = obj({
  id: str({ minLength: 1, description: 'Active session ID' }),
  fresh: opt(bool({ description: 'Force a fresh capture (default true)' })),
  grid: opt(bool({ description: 'Draw coordinate grid overlay on the screenshot' })),
  gridStep: opt(int({ minimum: 20, maximum: 500 })),
  format: opt(oneOf(['jpeg', 'png'] as const)),
}, { open: true });

const sessionIdParams = obj({
  id: str({ minLength: 1, description: 'Active session ID' }),
}, { open: true });

const listParams = obj({}, { open: true });

const closeParams = obj({
  id: opt(str({ minLength: 1, description: 'Session ID to close' })),
  all: opt(bool({ description: 'Set true to close all active sessions' })),
}, { open: true });

const errResult = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

function resolveEndpoint(opts: ComputerUseToolOptions): { ep?: { url: string; token: string }; error?: string } {
  try {
    return { ep: opts.endpoint ?? appEndpoint('computer-use') };
  } catch (err) {
    return { error: `Computer Use extension unavailable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function callAppJson<T>(
  opts: ComputerUseToolOptions,
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
  label: string,
  signal: AbortSignal | undefined,
): Promise<{ data?: T; error?: string }> {
  const { ep, error } = resolveEndpoint(opts);
  if (!ep) return { error };
  const headers: Record<string, string> = {
    authorization: `Bearer ${ep.token}`,
    ...(body !== undefined && { 'content-type': 'application/json' }),
  };
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(`${ep.url}${path}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal,
    });
  } catch (err) {
    return { error: `${label} failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!res.ok) {
    return { error: `${label} failed (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}` };
  }
  return { data: (await res.json()) as T };
}

function formatSessionLine(s: ComputerSessionSummary): string {
  const driverTag = s.driver
    ? ` [${s.driver}${s.device ? `:${s.device}` : ''}${s.apiLevel ? ` API ${s.apiLevel}` : ''}]`
    : '';
  const parts = [`Session "${s.id}"${driverTag}`, `${s.width}x${s.height}`, s.url];
  if (s.title) parts.push(`"${s.title}"`);
  return parts.join(' | ');
}

function formatDomHintsCompact(hints: readonly DomHintElement[] | undefined): string {
  if (!hints?.length) return '';
  const items = hints.slice(0, 25).map((el) => {
    const cx = el.centerX ?? Math.round(el.x + el.width / 2);
    const cy = el.centerY ?? Math.round(el.y + el.height / 2);
    const label = el.text || el.ariaLabel || el.id || el.testId || el.role || '';
    const canvasTag = el.isCanvas || el.tag.toLowerCase() === 'canvas' ? ' [CANVAS]' : '';
    return `- <${el.tag}>${canvasTag}${label ? ` "${label.slice(0, 60)}"` : ''} @ (${cx}, ${cy}) box ${Math.round(el.x)},${Math.round(el.y)} ${Math.round(el.width)}x${Math.round(el.height)}`;
  });
  const more = hints.length > 25 ? `\n(+${hints.length - 25} more; call computer_dom_hint for full list)` : '';
  return `\nDOM/Canvas hints (${hints.length}):\n${items.join('\n')}${more}`;
}

function formatErrorsSection(errors: ComputerRecentErrors | undefined, heading: string): string {
  if (!errors) return '';
  const lines: string[] = [];
  for (const c of errors.consoleErrors ?? []) lines.push(`- [console.${c.type}] ${c.text.slice(0, 200)}`);
  for (const p of errors.pageErrors ?? []) lines.push(`- [pageerror] ${p.message.slice(0, 200)}`);
  for (const n of errors.networkErrors ?? []) {
    const detail = n.status ? `HTTP ${n.status}` : (n.failureText || 'failed');
    lines.push(`- [network] ${n.method ?? 'GET'} ${n.url} (${detail})`);
  }
  return lines.length ? `\n${heading} (${lines.length}):\n${lines.slice(0, 15).join('\n')}` : '';
}

// Place TextContent (viewport, DOM/canvas hints, errors) before ImageContent per Anthropic computer-use grounding guidance.
function withScreenshot(text: string, screenshot: ComputerScreenshot | undefined): Array<TextContent | ImageContent> {
  const out: Array<TextContent | ImageContent> = [{ type: 'text', text }];
  if (screenshot?.base64) {
    out.push({ type: 'image', data: screenshot.base64, mimeType: screenshot.mimeType || 'image/jpeg' });
  }
  return out;
}

function buildActionPayload(args: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(args.actions)) {
    return {
      actions: args.actions,
      ...(args.waitAfterMs !== undefined && { waitAfterMs: args.waitAfterMs }),
      ...(args.grid !== undefined && { grid: args.grid }),
      ...(args.gridStep !== undefined && { gridStep: args.gridStep }),
      ...(args.format !== undefined && { format: args.format }),
    };
  }
  const { id: _id, waitAfterMs, grid, gridStep, format, ...single } = args;
  return {
    actions: [single],
    ...(waitAfterMs !== undefined && { waitAfterMs }),
    ...(grid !== undefined && { grid }),
    ...(gridStep !== undefined && { gridStep }),
    ...(format !== undefined && { format }),
  };
}

/** Tool: open or reopen a stateful browser or Android session and return its initial screenshot, UI hints, and boot errors. */
export function computerOpenTool(opts: ComputerUseToolOptions = {}) {
  return defineTool({
    name: 'computer_open',
    description: 'Open or reopen a stateful browser or Android (ADB) session at an allowed http(s) URL or Android package (`android://<package>` / `package`). Supports desktop/mobile browser presets and Android APK installation (`apkUrl`/`apkPath`) + `clearData`. Returns the initial screenshot, UI/DOM bounding boxes, and boot errors.',
    parameters: openParams,
    replay: 'safe',
    async execute(args, _api, ctx) {
      const { data, error } = await callAppJson<ComputerOpenResult>(opts, 'POST', '/sessions', args as Record<string, unknown>, 'computer_open', ctx.abortSignal);
      if (error || !data) return errResult(error ?? 'computer_open returned no data.');
      const text = `${formatSessionLine(data.session)}${formatDomHintsCompact(data.domHints)}${formatErrorsSection(data.recentErrors, 'Boot errors')}`;
      return { output: withScreenshot(text, data.screenshot) };
    },
  });
}

/** Tool: execute 1..20 pointer/keyboard/navigation actions on an active session and return the updated screenshot and new errors. */
export function computerActionTool(opts: ComputerUseToolOptions = {}) {
  return defineTool({
    name: 'computer_action',
    description: 'Run 1-20 interactive actions (click, double_click, right_click, move, pointer_down, pointer_up, drag, hold, scroll, type, press, key_hold, wait, navigate, reload) in a stateful browser session and return the updated screenshot and any new console/page/network errors.',
    parameters: actionParams,
    replay: 'safe',
    async execute(args, _api, ctx) {
      const rec = args as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id) return errResult('id is required.');
      if (!Array.isArray(rec.actions) && typeof rec.type !== 'string') {
        return errResult('Provide either "actions" array or a single action shorthand with "type".');
      }
      const { data, error } = await callAppJson<ComputerActionResult>(
        opts, 'POST', `/sessions/${encodeURIComponent(id)}/action`, buildActionPayload(rec), 'computer_action', ctx.abortSignal,
      );
      if (error || !data) return errResult(error ?? 'computer_action returned no data.');
      const text = `${formatSessionLine(data.session)}${formatErrorsSection(data.newErrors, 'New errors')}`;
      return { output: withScreenshot(text, data.screenshot) };
    },
  });
}

/** Tool: capture a fresh screenshot of an active browser session. */
export function computerScreenshotTool(opts: ComputerUseToolOptions = {}) {
  return defineTool({
    name: 'computer_screenshot',
    description: 'Capture a fresh screenshot of an active browser session with optional pixel coordinate grid overlay.',
    parameters: screenshotParams,
    replay: 'safe',
    async execute(args, _api, ctx) {
      const q = new URLSearchParams({ fresh: String(args.fresh ?? true) });
      if (args.grid !== undefined) q.set('grid', String(args.grid));
      if (args.gridStep !== undefined) q.set('gridStep', String(args.gridStep));
      if (args.format) q.set('format', args.format);
      const { data, error } = await callAppJson<ComputerScreenshotResponse>(
        opts, 'GET', `/sessions/${encodeURIComponent(args.id)}/screenshot?${q}`, undefined, 'computer_screenshot', ctx.abortSignal,
      );
      if (error || !data) return errResult(error ?? 'computer_screenshot returned no data.');
      return { output: withScreenshot(formatSessionLine(data.session), data.screenshot) };
    },
  });
}

/** Tool: return interactive DOM elements and `<canvas>` bounding boxes for an active session. */
export function computerDomHintTool(opts: ComputerUseToolOptions = {}) {
  return defineTool({
    name: 'computer_dom_hint',
    description: 'Inspect interactive DOM elements (buttons, inputs, links) and <canvas> bounding boxes with exact viewport coordinates for an active session.',
    parameters: sessionIdParams,
    replay: 'safe',
    async execute(args, _api, ctx) {
      const { data, error } = await callAppJson<ComputerDomHintsResponse>(
        opts, 'GET', `/sessions/${encodeURIComponent(args.id)}/dom-hint`, undefined, 'computer_dom_hint', ctx.abortSignal,
      );
      if (error || !data) return errResult(error ?? 'computer_dom_hint returned no data.');
      return { output: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    },
  });
}

/** Tool: inspect console logs, page errors, failed network requests, and action history for a session. */
export function computerLogsTool(opts: ComputerUseToolOptions = {}) {
  return defineTool({
    name: 'computer_logs',
    description: 'Inspect browser console messages, uncaught page errors, failed network/WebSocket requests, and recorded action history for an active session.',
    parameters: sessionIdParams,
    replay: 'safe',
    async execute(args, _api, ctx) {
      const { data, error } = await callAppJson<ComputerLogs>(
        opts, 'GET', `/sessions/${encodeURIComponent(args.id)}/logs`, undefined, 'computer_logs', ctx.abortSignal,
      );
      if (error || !data) return errResult(error ?? 'computer_logs returned no data.');
      return { output: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    },
  });
}

/** Tool: list all active computer-use browser sessions. */
export function computerListTool(opts: ComputerUseToolOptions = {}) {
  return defineTool({
    name: 'computer_list',
    description: 'List all currently active computer-use sessions along with viewport dimensions, URLs, and capacity limits.',
    parameters: listParams,
    replay: 'safe',
    async execute(_args, _api, ctx) {
      const { data, error } = await callAppJson<ComputerSessionsResponse>(opts, 'GET', '/sessions', undefined, 'computer_list', ctx.abortSignal);
      if (error || !data) return errResult(error ?? 'computer_list returned no data.');
      return { output: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    },
  });
}

/** Tool: close one named session or all active sessions. */
export function computerCloseTool(opts: ComputerUseToolOptions = {}) {
  return defineTool({
    name: 'computer_close',
    description: 'Close one computer-use session by id or close all active sessions with { all: true }. Always call before finishing a playtest.',
    parameters: closeParams,
    replay: 'safe',
    async execute(args, _api, ctx) {
      if (args.all) {
        const { data, error } = await callAppJson<ComputerCloseAllResult>(opts, 'DELETE', '/sessions', undefined, 'computer_close', ctx.abortSignal);
        if (error || !data) return errResult(error ?? 'Failed to close active sessions.');
        return {
          output: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          ...(data.errors.length > 0 && { isError: true }),
        };
      }
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!id) return errResult('Provide either "id" or "all: true".');
      const { data, error } = await callAppJson<ComputerCloseResult>(
        opts, 'DELETE', `/sessions/${encodeURIComponent(id)}`, undefined, 'computer_close', ctx.abortSignal,
      );
      if (error || !data) return errResult(error ?? 'computer_close returned no data.');
      return { output: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    },
  });
}

/** Session extension registering deferred `computer_*` vision tools and `playtest.report` artifact support. */
export function computerUseSessionExtensions(opts: ComputerUseToolOptions = {}): Extension[] {
  const deferred = opts.deferred ?? true;
  const tools = [
    computerOpenTool(opts) as unknown as ToolRegistration,
    computerActionTool(opts) as unknown as ToolRegistration,
    computerScreenshotTool(opts) as unknown as ToolRegistration,
    computerDomHintTool(opts) as unknown as ToolRegistration,
    computerLogsTool(opts) as unknown as ToolRegistration,
    computerListTool(opts) as unknown as ToolRegistration,
    computerCloseTool(opts) as unknown as ToolRegistration,
  ];
  return [
    defineExtension({ name: 'computer-use', tools: deferTools(tools, deferred) }),
    artifactsExtension([playtestReportKind], { deferred }),
  ];
}
