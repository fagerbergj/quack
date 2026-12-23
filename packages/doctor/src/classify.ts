import { createHash } from 'node:crypto';
import type { DiagnosticCategory, DiagnosticEvent, DiagnosticSeverity, IncidentAudience } from './types.ts';

export const OPERATOR_CATEGORIES: readonly DiagnosticCategory[] = ['auth', 'quota', 'connection', 'sandbox_env'];
const OPERATOR_CATEGORY_SET = new Set<DiagnosticCategory>(OPERATOR_CATEGORIES);

/** Maps a diagnostic category to its primary remediation audience (`operator` config/env vs `internal` code/model defects). */
export function classifyAudience(category: DiagnosticCategory): IncidentAudience {
  return OPERATOR_CATEGORY_SET.has(category) ? 'operator' : 'internal';
}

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
const CLASSIFIER_VERSION = 'v5';
const ROUTINE_NOISE_PATTERNS: readonly RegExp[] = [
  /^\s*Rejected by\s+[^:\n]+(?::|$)/,
  /Tool\s+\S+\s+was interrupted/i,
  /validation failed for tool\s+["'][^"']+["']/i,
  /could not find the exact text in\b/i,
  /found\s+\d+\s+occurrences of the text in\b/i,
  /nothing was pushed:.*moved from [0-9a-f]+ to [0-9a-f]+ since checkout/i,
  /not delivered;\s*[a-z0-9._-]+\s+v\d+:/i,
  /(?:^|\b)[a-z][a-z0-9._-]+\.[a-z0-9._-]+\s+v\d+:\s*\d+%[^\n]*\bfailed:/i,
  /does not match\s+[a-z][a-z0-9._-]+\.[a-z0-9._-]+\s*:/i,
];

type CanonicalPattern = {
  re: RegExp;
  category: DiagnosticCategory;
  severity: DiagnosticSeverity;
  key: (m: RegExpExecArray, tool: string) => string;
  title: (m: RegExpExecArray, tool: string) => string;
};

const CANONICAL_PATTERNS: CanonicalPattern[] = [
  {
    re: /author identity unknown|please tell me who you are.*user\.email/i,
    category: 'sandbox_env',
    severity: 'warn',
    key: () => 'git:author-identity-unknown',
    title: () => 'Git author identity not configured',
  },
  {
    re: /(?::\s*line\s+\d+:\s*|^|\s)([a-z0-9._-]+):\s*command not found/i,
    category: 'sandbox_env',
    severity: 'warn',
    key: (m) => `cmd-not-found:${m[1]!.toLowerCase()}`,
    title: (m) => `Missing command in sandbox: ${m[1]!}`,
  },
  {
    re: /error\s+\[err_module_not_found\]:\s*cannot find (?:package|module)\s+['"`]((?![./])(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._/-]*)['"`]/i,
    category: 'sandbox_env',
    severity: 'warn',
    key: (m) => `missing-module:${m[1]!.toLowerCase()}`,
    title: (m) => `Missing module in sandbox: ${m[1]!}`,
  },
  {
    re: /not delivered;\s*([a-z0-9._-]+)\s+v\d+:/i,
    category: 'tool_error',
    severity: 'warn',
    key: (m, tool) => `rubric-failed:${tool}:${m[1]!.toLowerCase()}`,
    title: (m) => `${m[1]!} delivery blocked by rubric`,
  },
  {
    re: /(?:^|\b)([a-z][a-z0-9._-]+\.[a-z0-9._-]+)\s+v\d+:\s*\d+%[^\n]*\bfailed:/i,
    category: 'tool_error',
    severity: 'warn',
    key: (m, tool) => `rubric-check:${tool}:${m[1]!.toLowerCase()}`,
    title: (m) => `${m[1]!} failed rubric check`,
  },
  {
    re: /does not match\s+([a-z][a-z0-9._-]+\.[a-z0-9._-]+)\s*:/i,
    category: 'tool_error',
    severity: 'warn',
    key: (m, tool) => `artifact-format:${tool}:${m[1]!.toLowerCase()}`,
    title: (m) => `${m[1]!} format check failed`,
  },
  {
    re: /could not find the exact text in\b/i,
    category: 'tool_error',
    severity: 'warn',
    key: (_m, tool) => `edit-mismatch:${tool}`,
    title: () => 'File edit failed: target text mismatch',
  },
];

const HTTP_STATUS_PREFIX = String.raw`\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[_\s-]?code)?|code|error|answered|returned|responded(?:\s+with)?|failed(?:\s+with)?)(?:["']?\s*[:=]\s*|\s+)|(?<!["']):\s+`;
const httpStatus = (codes: string) => `(?:${HTTP_STATUS_PREFIX})(?:${codes})\\b(?!['"])`;

const RULES: Array<{ re: RegExp; category: DiagnosticCategory; severity: DiagnosticSeverity; label: string }> = [
  { re: new RegExp(`${httpStatus('402')}|payment required|insufficient credits?|quota exceeded|billing|out of credits`, 'i'), category: 'quota', severity: 'critical', label: 'Quota or billing exhausted' },
  { re: new RegExp(`${httpStatus('401')}|invalid_grant|token (?:has been )?expired|unauthorized|authentication failed|${httpStatus('403')}.*(?:forbidden|permission|token|auth)|(?<!['"])\\b403\\s+forbidden\\b`, 'i'), category: 'auth', severity: 'critical', label: 'Authentication or authorization failure' },
  { re: /compaction failed|model_error|context_length|token limit|summarization hit the token limit/i, category: 'model_fault', severity: 'critical', label: 'Model or compaction fault' },
  { re: new RegExp(`econnrefused|etimedout|enotfound|econnreset|socket hang up|fetch failed|${httpStatus('50[234]|429')}|too many requests|rate limit|bad gateway|service unavailable|gateway time-?out`, 'i'), category: 'connection', severity: 'warn', label: 'Upstream connection or rate-limit failure' },
  { re: /\bcommand not found\b|author identity unknown|\beacces\b|permission denied/i, category: 'sandbox_env', severity: 'warn', label: 'Sandbox environment or missing dependency' },
  { re: /loop guard|unknown tool|repeated identical/i, category: 'loop_guard', severity: 'warn', label: 'Loop guard or unknown tool call' },
];

const isRoutineNoise = (text: string) => ROUTINE_NOISE_PATTERNS.some((re) => re.test(text));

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

function matchCanonical(tool: string, text: string): { category: DiagnosticCategory; severity: DiagnosticSeverity; title: string; key: string } | undefined {
  for (const pat of CANONICAL_PATTERNS) {
    const m = pat.re.exec(text);
    if (m) return { category: pat.category, severity: pat.severity, title: pat.title(m, tool), key: pat.key(m, tool) };
  }
  return undefined;
}

function matchRule(tool: string, text: string): { category: DiagnosticCategory; severity: DiagnosticSeverity; title: string } | undefined {
  for (const rule of RULES) {
    if (rule.re.test(text)) return { category: rule.category, severity: rule.severity, title: `${tool}: ${rule.label}` };
  }
  return undefined;
}

function matchKnownError(tool: string, text: string): { category: DiagnosticCategory; severity: DiagnosticSeverity; title: string } | undefined {
  const canonical = matchCanonical(tool, text);
  if (canonical) return { category: canonical.category, severity: canonical.severity, title: canonical.title };
  return matchRule(tool, text);
}

/** Computes a deterministic 16-char fingerprint for an error class, tool and message. */
export function fingerprintError(category: DiagnosticCategory, tool: string, text: string): string {
  const canonical = matchCanonical(tool, text);
  const basis = canonical ? `canonical:${canonical.key}` : `${category}\0${tool}\0${normalizeErrorText(text)}`;
  return createHash('sha256').update(basis).digest('hex').slice(0, 16);
}

/** Classifies an error snippet into a diagnostic category, severity and concise title. */
export function classifyError(tool: string, text: string): { category: DiagnosticCategory; severity: DiagnosticSeverity; title: string } {
  return matchKnownError(tool, text) ?? { category: 'tool_error', severity: 'warn', title: `${tool}: Tool error` };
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

function transcriptToolEvent(
  msg: NonNullable<ExportedTranscriptEntry['model']>[number],
  seenAt: number,
): { tool: string; text: string; event: DiagnosticEvent } | undefined {
  if (!msg.isError) return undefined;
  const tool = msg.toolName || 'tool';
  const text = extractText(msg.content);
  if (!text.trim() || isRoutineNoise(text)) return undefined;
  const known = matchKnownError(tool, text);
  if (tool === 'bash' && !known) return undefined;
  return { tool, text, event: makeEvent(tool, text, seenAt, known) };
}

function extractTranscriptEvents(transcript: ExportedTranscriptEntry[], fallbackTs: number): DiagnosticEvent[] {
  const events: DiagnosticEvent[] = [];
  const toolFailCounts = new Map<string, { count: number; lastText: string; seenAt: number }>();

  for (const entry of transcript) {
    if (entry.kind !== 'pi.tool-result') continue;
    const seenAt = entryTime(entry, fallbackTs);
    for (const msg of entry.model ?? []) {
      const hit = transcriptToolEvent(msg, seenAt);
      if (!hit) continue;
      events.push(hit.event);
      const prev = toolFailCounts.get(hit.tool);
      toolFailCounts.set(hit.tool, { count: (prev?.count ?? 0) + 1, lastText: hit.text, seenAt });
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
    .update(JSON.stringify({ v: CLASSIFIER_VERSION, sessionKey, outcome, events: events.map((e) => [e.fingerprint, e.excerpt]) }))
    .digest('hex')
    .slice(0, 16);
  return { sessionKey, outcome, silentSuccess, contentHash, events };
}
