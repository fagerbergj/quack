import { createClient } from '../../api.ts';

const api = createClient('apps/computer-use');

export type ComputerViewportPreset = 'desktop' | 'mobile';
export type PlaytestVerdict = 'pass' | 'issues_found' | 'broken';
export type PlaytestBugSeverity = 'critical' | 'major' | 'minor' | 'cosmetic';

export type ComputerDriverKind = 'browser' | 'android';

export type ComputerSessionSummary = {
  id: string;
  driver?: ComputerDriverKind;
  device?: string;
  apiLevel?: number;
  url: string;
  title?: string;
  width: number;
  height: number;
  viewport?: { width: number; height: number };
  preset?: ComputerViewportPreset;
  colorScheme?: 'light' | 'dark';
  hasTouch?: boolean;
  createdAt?: string;
  lastActivityAt?: string;
  lastActiveAt?: string;
  actionCount?: number;
  errorCount?: number;
  errorCounts?: { console?: number; page?: number; network?: number };
};

export type ComputerHealth = {
  ok: boolean;
  driver: string;
  activeSessions: number;
  maxSessions: number;
};

export type ComputerDriverStatus = {
  kind: ComputerDriverKind;
  reachable: boolean;
  error?: string;
  health?: ComputerHealth;
  maxSessions: number;
};

export type ComputerOverview =
  | { configured: false; driver: string; message: string }
  | {
      configured: true;
      driver: string;
      reachable: boolean;
      error?: string;
      health?: ComputerHealth;
      drivers?: ComputerDriverStatus[];
      sessions: ComputerSessionSummary[];
      maxSessions: number;
      allowedHosts: string[];
      allowPublicUrls: boolean;
      defaultGrid: boolean;
    };

export type ComputerConsoleEntry = { type: string; text: string; timestamp?: string; location?: string };
export type ComputerPageError = { message: string; stack?: string; timestamp?: string };
export type ComputerNetworkError = { url: string; method?: string; status?: number; failureText?: string; resourceType?: string; timestamp?: string };
export type ComputerActionLogEntry = { at?: string; action: Record<string, unknown>; durationMs?: number; error?: string };

export type ComputerLogs = {
  session: ComputerSessionSummary;
  console: ComputerConsoleEntry[];
  pageErrors: ComputerPageError[];
  networkErrors: ComputerNetworkError[];
  actions: ComputerActionLogEntry[];
};

export type PlaytestCheck = { name: string; passed: boolean; notes?: string };
export type PlaytestBug = Record<'title' | 'repro' | 'expected' | 'actual', string> & {
  severity: PlaytestBugSeverity;
  category?: string;
};
export type PlaytestReport = Record<'game' | 'url' | 'summary', string> & {
  verdict: PlaytestVerdict;
  viewportsTested: string[];
  checks: PlaytestCheck[];
  bugs: PlaytestBug[];
  consoleErrorCount: number;
  networkErrorCount: number;
};

export type PlaytestStartResult = Record<'sessionKey' | 'url' | 'game', string> & { created: boolean };

/** Parses serialized `playtest.report` JSON for rendering `PlaytestReportCard`. */
export function parsePlaytestReport(rawText: string | undefined): PlaytestReport | undefined {
  if (!rawText?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const candidate = parsed as Partial<PlaytestReport>;
  const validShape = typeof candidate.game === 'string'
    && typeof candidate.summary === 'string'
    && Array.isArray(candidate.checks)
    && Array.isArray(candidate.bugs);
  return validShape ? (candidate as PlaytestReport) : undefined;
}

export const getComputerUseOverview = () => api.get<ComputerOverview>('/overview');

export const getComputerSessionLogs = (id: string) =>
  api.get<ComputerLogs>(`/sessions/${encodeURIComponent(id)}/logs`);

export const stopComputerSession = (id: string) =>
  api.del<{ ok: true; closed: string }>(`/sessions/${encodeURIComponent(id)}`);

export const startPlaytest = (input: { url: string; driver?: ComputerDriverKind; game?: string; notes?: string; preset?: ComputerViewportPreset }) =>
  api.post<PlaytestStartResult>('/playtest', input);

export function sessionFrameUrl(id: string, opts: { grid: boolean; tick: number }): string {
  const q = new URLSearchParams({ fresh: 'true', grid: String(opts.grid), format: 'jpeg', t: String(opts.tick) });
  return `apps/computer-use/sessions/${encodeURIComponent(id)}/frame?${q}`;
}

export function sessionDimensions(s: ComputerSessionSummary): { width: number; height: number } {
  const width = Number.isFinite(s.width) && s.width > 0 ? s.width : (s.viewport?.width ?? 0);
  const height = Number.isFinite(s.height) && s.height > 0 ? s.height : (s.viewport?.height ?? 0);
  return { width, height };
}

export function sessionErrorCount(s: ComputerSessionSummary): number {
  if (s.errorCounts) {
    return (s.errorCounts.console ?? 0) + (s.errorCounts.page ?? 0) + (s.errorCounts.network ?? 0);
  }
  return typeof s.errorCount === 'number' && Number.isFinite(s.errorCount) ? Math.max(0, s.errorCount) : 0;
}

const strField = (rec: Record<string, unknown>, key: string): string =>
  typeof rec[key] === 'string' ? rec[key] : '';
const numField = (rec: Record<string, unknown>, key: string): number | undefined =>
  typeof rec[key] === 'number' ? rec[key] : undefined;

const ACTION_FORMATTERS: Record<string, (a: Record<string, unknown>) => string> = {
  drag: (a) => `drag (${numField(a, 'fromX') ?? 0}, ${numField(a, 'fromY') ?? 0}) → (${numField(a, 'toX') ?? 0}, ${numField(a, 'toY') ?? 0})`,
  type: (a) => `type "${strField(a, 'text').slice(0, 40)}"`,
  press: (a) => `press ${strField(a, 'key')}`,
  key_hold: (a) => `key_hold ${strField(a, 'key')}`,
  navigate: (a) => `navigate ${strField(a, 'url')}`,
  wait: (a) => `wait ${numField(a, 'ms') ?? 0}ms`,
};

function actionPayload(entry: ComputerActionLogEntry | Record<string, unknown>): Record<string, unknown> {
  const raw = entry as Record<string, unknown>;
  return raw.action && typeof raw.action === 'object' && !Array.isArray(raw.action)
    ? (raw.action as Record<string, unknown>)
    : raw;
}

/** Formats a canonical or flat sidecar action log entry for the session inspector. */
export function formatActionSummary(entry: ComputerActionLogEntry | Record<string, unknown>): string {
  const a = actionPayload(entry);
  const type = strField(a, 'type') || 'action';
  const custom = ACTION_FORMATTERS[type];
  if (custom) return custom(a);
  const x = numField(a, 'x');
  const y = numField(a, 'y');
  return x !== undefined && y !== undefined ? `${type} (${x}, ${y})` : type;
}
