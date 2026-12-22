import { createHash } from 'node:crypto';
import type { DiagnosticCategory, DiagnosticEvent, DiagnosticSeverity } from './types.ts';

export type ExportedTranscriptEntry = {
  kind: string;
  ts?: number | string;
  at?: number | string;
  timestamp?: number | string;
  model?: Array<{ role?: string; toolName?: string; isError?: boolean; content?: unknown; timestamp?: number | string }>;
};

export type ExportedArtifact = {
  kind: string;
  version: number;
  content: string;
  sealedAt: number;
  verdict?: { passed?: boolean; limitReached?: boolean; gatesFailed?: string[]; undecided?: string[] } | null;
};

export type ExportedSession = {
  session?: {
    key?: string;
    agent?: string;
    title?: string;
    state?: string;
    lastActivity?: string;
    lastRun?: { outcome?: string; failedSteps?: Array<{ step: string; error: string }> };
  };
  transcript?: ExportedTranscriptEntry[];
  artifacts?: ExportedArtifact[];
};

export type ExtractOptions = {
  outcome?: string;
  failedSteps?: Array<{ step: string; error: string }>;
};

const MAX_EXCERPT = 280;
const REPEATED_TOOL_THRESHOLD = 3;

const RULES: Array<{ re: RegExp; category: DiagnosticCategory; severity: DiagnosticSeverity; label: string }> = [
  { re: /\b402\b|payment required|insufficient credits?|quota exceeded|billing|out of credits/i, category: 'quota', severity: 'critical', label: 'Quota or billing exhausted' },
  { re: /\b401\b|invalid_grant|token (?:has been )?expired|unauthorized|authentication failed|\b403\b.*(?:forbidden|permission|token|auth)/i, category: 'auth', severity: 'critical', label: 'Authentication or authorization failure' },
  { re: /compaction failed|model_error|context_length|token limit|summarization hit the token limit/i, category: 'model_fault', severity: 'critical', label: 'Model or compaction fault' },
  { re: /econnrefused|etimedout|enotfound|econnreset|socket hang up|fetch failed|\b50[234]\b|\b429\b|rate limit|bad gateway|service unavailable/i, category: 'connection', severity: 'warn', label: 'Upstream connection or rate-limit failure' },
  { re: /err_module_not_found|cannot find (?:package|module)|node_modules|command not found|no such file or directory|enoent|eacces|permission denied/i, category: 'sandbox_env', severity: 'warn', label: 'Sandbox environment or missing dependency' },
  { re: /loop guard|unknown tool|repeated identical/i, category: 'loop_guard', severity: 'warn', label: 'Loop guard or unknown tool call' },
];

const IMPLICIT_ERROR_RE = /\b40[123]\b|\b429\b|\b50[234]\b|econnrefused|etimedout|enotfound|err_module_not_found|cannot find (?:package|module)|command not found|no such file or directory|invalid_grant|payment required|compaction failed/i;

const clip = (s: string, max = MAX_EXCERPT) => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Strips volatile IDs, timestamps, URLs and numbers so recurring errors share one fingerprint. */
export function normalizeErrorText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/g, '<ts>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\b[0-9a-f]{12,64}\b/g, '<hex>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<ip>')
    .replace(/https?:\/\/[^\s"'<>]+/g, (u) => u.split('?')[0]!)
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** Computes a deterministic 16-char fingerprint for an error class, tool and message. */
export function fingerprintError(category: DiagnosticCategory, tool: string, text: string): string {
  return createHash('sha256').update(`${category}\0${tool}\0${normalizeErrorText(text)}`).digest('hex').slice(0, 16);
}

/** Classifies an error snippet into a diagnostic category, severity and concise title. */
export function classifyError(tool: string, text: string): { category: DiagnosticCategory; severity: DiagnosticSeverity; title: string } {
  for (const rule of RULES) {
    if (rule.re.test(text)) return { category: rule.category, severity: rule.severity, title: `${tool}: ${rule.label}` };
  }
  return { category: 'tool_error', severity: 'warn', title: `${tool}: Tool error` };
}

function entryTime(entry: ExportedTranscriptEntry, fallback: number): number {
  const raw = entry.ts ?? entry.at ?? entry.timestamp ?? entry.model?.[0]?.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const chunks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const { type, text } = part as { type?: unknown; text?: unknown };
    if (type === 'text' && typeof text === 'string') chunks.push(text);
  }
  return chunks.join('\n');
}

function makeEvent(tool: string, text: string, seenAt: number, override?: { category: DiagnosticCategory; severity: DiagnosticSeverity; title: string }): DiagnosticEvent {
  const cls = override ?? classifyError(tool, text);
  return {
    fingerprint: fingerprintError(cls.category, tool, text),
    category: cls.category,
    severity: cls.severity,
    tool,
    title: cls.title,
    excerpt: clip(text),
    seenAt,
  };
}

function extractTranscriptEvents(transcript: ExportedTranscriptEntry[], fallbackTs: number): DiagnosticEvent[] {
  const events: DiagnosticEvent[] = [];
  const toolFailCounts = new Map<string, { count: number; lastText: string; seenAt: number }>();

  for (const entry of transcript) {
    if (entry.kind !== 'pi.tool-result') continue;
    const seenAt = entryTime(entry, fallbackTs);
    for (const msg of entry.model ?? []) {
      const tool = msg.toolName || 'tool';
      const text = extractText(msg.content);
      if (!text.trim()) continue;
      if (!msg.isError && !IMPLICIT_ERROR_RE.test(text)) continue;
      events.push(makeEvent(tool, text, seenAt));
      if (msg.isError) {
        const prev = toolFailCounts.get(tool);
        toolFailCounts.set(tool, { count: (prev?.count ?? 0) + 1, lastText: text, seenAt });
      }
    }
  }

  for (const [tool, info] of toolFailCounts) {
    if (info.count >= REPEATED_TOOL_THRESHOLD) {
      events.push(makeEvent(tool, `repeated tool failures (${info.count}x): ${info.lastText}`, info.seenAt, {
        category: 'loop_guard',
        severity: 'warn',
        title: `${tool}: Repeated failures in one session`,
      }));
    }
  }
  return events;
}

function extractArtifactEvents(artifacts: ExportedArtifact[]): DiagnosticEvent[] {
  const events: DiagnosticEvent[] = [];
  for (const art of artifacts) {
    const v = art.verdict;
    if (!v) continue;
    if (v.undecided?.length) {
      events.push(makeEvent(`judge:${art.kind}`, `judge undecided checks: ${v.undecided.join(', ')}`, art.sealedAt, {
        category: 'judge_outage',
        severity: 'warn',
        title: `judge:${art.kind}: Undecided judge checks`,
      }));
    }
    if (v.limitReached && v.passed === false) {
      events.push(makeEvent(`judge:${art.kind}`, `judge revision limit reached; failed gates: ${(v.gatesFailed ?? []).join(', ') || 'none'}`, art.sealedAt, {
        category: 'tool_error',
        severity: 'warn',
        title: `judge:${art.kind}: Revision limit reached`,
      }));
    }
  }
  return events;
}

/** Deterministically extracts fingerprinted diagnostic events and silent-success status from an exported session. */
export function extractDiagnostics(exported: ExportedSession, opts: ExtractOptions = {}): {
  sessionKey: string;
  outcome: string;
  silentSuccess: boolean;
  contentHash: string;
  events: DiagnosticEvent[];
} {
  const sessionKey = exported.session?.key ?? 'unknown';
  const fallbackTs = exported.session?.lastActivity ? (Date.parse(exported.session.lastActivity) || Date.now()) : Date.now();
  const outcome = opts.outcome ?? exported.session?.lastRun?.outcome ?? 'unknown';
  const failedSteps = opts.failedSteps ?? exported.session?.lastRun?.failedSteps ?? [];

  const events: DiagnosticEvent[] = [
    ...extractTranscriptEvents(exported.transcript ?? [], fallbackTs),
    ...extractArtifactEvents(exported.artifacts ?? []),
    ...failedSteps.filter((s) => s.error?.trim()).map((s) => makeEvent(s.step || 'step', s.error, fallbackTs)),
  ];

  const silentSuccess = outcome === 'succeeded' && events.length > 0;
  const contentHash = createHash('sha256')
    .update(JSON.stringify({ sessionKey, outcome, events: events.map((e) => [e.fingerprint, e.excerpt]) }))
    .digest('hex')
    .slice(0, 16);
  return { sessionKey, outcome, silentSuccess, contentHash, events };
}
