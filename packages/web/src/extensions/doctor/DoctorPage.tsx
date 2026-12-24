import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ActionMenu,
  Badge,
  Button,
  EmptyState,
  Field,
  FilterButton,
  FilterChip,
  IconButton,
  ListCard,
  MenuItem,
  PageHeader,
  Section,
  ToggleChip,
} from '../../ui/index.ts';
import {
  ackDoctorIncident,
  fixDoctorIncidentPr,
  getDoctorIncident,
  getDoctorSummary,
  investigateDoctor,
  listDoctorIncidents,
  runDoctorProbes,
  runDoctorScan,
  type DoctorIncident,
  type DoctorOccurrence,
  type DoctorProbeResult,
  type DoctorSummary,
  type IncidentAudience,
  type IncidentStatus,
} from './api.ts';
import { parseQuickFixTarget, QuickFixModal, type QuickFixTarget } from './QuickFixModal.tsx';

type SeverityFilter = 'all' | 'critical' | 'warn';
type ContextualAction = { label: string; href: string };

const STATUS_OPTIONS: ReadonlyArray<readonly [IncidentStatus, string]> = [
  ['open', 'Open'],
  ['acknowledged', 'Acknowledged'],
  ['resolved', 'Resolved'],
];

const STATUS_LABELS: Record<IncidentStatus, string> = {
  open: 'Open',
  acknowledged: 'Acknowledged',
  resolved: 'Resolved',
};

const SEV_RANK: Record<string, number> = { critical: 0, warn: 1, info: 2 };
const SEV_DOT: Record<string, string> = { critical: 'bg-danger', warn: 'bg-warning', info: 'bg-muted' };
const SEV_LABEL: Record<string, string> = { critical: 'Critical', warn: 'Warning', info: 'Info' };
const PROBE_DOT: Record<DoctorProbeResult['status'], string> = { ok: 'bg-success', warn: 'bg-warning', error: 'bg-danger', na: 'bg-muted' };
const PROBE_LABEL: Record<DoctorProbeResult['status'], string> = { ok: 'Healthy', warn: 'Degraded', error: 'Error', na: 'Unconfigured' };

const PROBE_NAMES: Record<string, string> = {
  'provider:local': 'Local models',
  'provider:clef': 'Clef decision model',
  'env:exa': 'Exa web search',
  'env:github': 'GitHub',
  'env:google': 'Google',
  'env:remarkable': 'reMarkable',
};

const PROBE_ACTIONS: Record<string, ContextualAction> = {
  'env:exa': { label: 'Update API key', href: '#/settings/extensions/research?field=exaApiKey' },
  'env:github': { label: 'Configure GitHub', href: '#/settings/extensions/github?field=appId' },
  'env:google': { label: 'Reconnect Google', href: '#/settings/extensions/google?field=clientId' },
  'env:remarkable': { label: 'Configure reMarkable', href: '#/settings/extensions/remarkable?field=url' },
};

const OPERATOR_ACTION_RULES: ReadonlyArray<{ test: (inc: DoctorIncident, hay: string) => boolean; action: ContextualAction }> = [
  { test: (i) => i.tool === 'web_search', action: { label: 'Update API key', href: '#/settings/extensions/research?field=exaApiKey' } },
  { test: (i) => i.tool.startsWith('gmail_') || i.tool.startsWith('calendar_'), action: { label: 'Reconnect Google', href: '#/settings/extensions/google' } },
  { test: (i) => i.tool.startsWith('github') || i.tool.startsWith('gh_'), action: { label: 'Configure GitHub', href: '#/settings/extensions/github?field=appId' } },
  { test: (i) => i.tool.startsWith('remarkable'), action: { label: 'Configure reMarkable', href: '#/settings/extensions/remarkable?field=url' } },
  { test: (i) => i.tool.startsWith('provider:'), action: { label: 'Configure models', href: '#/settings/models' } },
  { test: (i) => i.category === 'auth', action: { label: 'Update API key', href: '#/settings/secrets' } },
  { test: (i, h) => i.category === 'quota' && /\bexa\b/i.test(h), action: { label: 'Update API key', href: '#/settings/extensions/research?field=exaApiKey' } },
  { test: (i) => i.category === 'quota', action: { label: 'Update API key', href: '#/settings/secrets' } },
  { test: (i) => i.category === 'model_fault', action: { label: 'Configure models', href: '#/settings/models' } },
  { test: (_i, h) => /\bexa\b/i.test(h), action: { label: 'Update API key', href: '#/settings/extensions/research?field=exaApiKey' } },
  { test: (_i, h) => /\bgoogle\b|gmail|calendar/i.test(h), action: { label: 'Reconnect Google', href: '#/settings/extensions/google' } },
  { test: (_i, h) => /\bgithub\b/i.test(h), action: { label: 'Configure GitHub', href: '#/settings/extensions/github?field=appId' } },
  { test: (_i, h) => /\bremarkable\b/i.test(h), action: { label: 'Configure reMarkable', href: '#/settings/extensions/remarkable?field=url' } },
  { test: (_i, h) => /\bollama\b|llm-swap|\bprovider\b|\bmodel\b/i.test(h), action: { label: 'Configure models', href: '#/settings/models' } },
];

const EXCERPT_RULES: ReadonlyArray<[RegExp, (m: RegExpExecArray) => string]> = [
  [/author identity unknown/i, () => 'Git user.name and user.email are not configured in the sandbox.'],
  [/(?:\/bin\/bash|bash|sh):(?:\s*line\s+\d+:)?\s*([a-z0-9._-]+:\s*command not found)/i, (m) => m[1]!],
  [/Error \[ERR_MODULE_NOT_FOUND\]:\s*([^\n]+)/i, (m) => m[1]!.replace(/\s+imported from\b.*$/, '')],
  [/^Not delivered;\s*([a-z0-9._-]+)\s+v\d+:\s*(\d+%)\s*(?:\([^)]*\))?\s*(?:,\s*)?(.*)$/i, (m) => `${m[1]!} scored ${m[2]!}${m[3] ? ` — ${m[3]}` : ''}`],
  [/^([a-z][a-z0-9._-]+\.[a-z0-9._-]+)\s+v\d+:\s*(\d+%)\s*(?:\([^)]*\))?,?\s*failed:\s*(?:-\s*)?(.*)$/i, (m) => `Scored ${m[2]!} — ${m[3]!.replace(/^missed\s+[a-z0-9._-]+\s*(?:\([^)]*\))?:\s*/i, '')}`],
  [/^Traceback \(most recent call last\):[\s\S]*?([A-Za-z_][\w.]*(?:Error|Exception):\s*[^\n]+)$/, (m) => m[1]!],
  [/^Traceback \(most recent call last\):/, () => 'Python script raised an unhandled exception (expand for traceback).'],
];

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function formatProbeName(name: string): string {
  if (Object.hasOwn(PROBE_NAMES, name)) return PROBE_NAMES[name]!;
  const [prefix, raw] = name.split(':', 2);
  if (!raw) return name;
  const label = raw.charAt(0).toUpperCase() + raw.slice(1);
  return prefix === 'provider' ? `${label} models` : label;
}

function formatProbeDetail(p: DoctorProbeResult): string {
  if (p.status === 'ok' && /set \(env presence only/i.test(p.detail)) return 'Configured';
  if (p.status === 'na' && /not set \(env presence only/i.test(p.detail)) return 'Not configured';
  if (p.status === 'ok' && /^HTTP 200\b/.test(p.detail)) return 'Reachable';
  return p.detail;
}

function probeAction(name: string): ContextualAction {
  if (Object.hasOwn(PROBE_ACTIONS, name)) return PROBE_ACTIONS[name]!;
  if (name.startsWith('provider:')) return { label: 'Configure models', href: '#/settings/models' };
  return { label: 'Inspect settings', href: '#/settings' };
}

function operatorAction(inc: DoctorIncident): ContextualAction {
  const hay = `${inc.tool} ${inc.title} ${inc.sampleExcerpt}`;
  const hit = OPERATOR_ACTION_RULES.find((r) => r.test(inc, hay));
  return hit ? hit.action : { label: 'Inspect settings', href: '#/settings' };
}

/** Condenses verbose diagnostic excerpts into a concise one-line summary for incident rows. */
export function summarizeExcerpt(raw: string): string {
  const cleaned = raw.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/\s+/g, ' ').trim();
  for (const [re, format] of EXCERPT_RULES) {
    const m = re.exec(cleaned);
    if (m) return format(m).trim();
  }
  return cleaned;
}

function relativeAge(ts: number): string {
  if (!ts) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

function buildLead(summary: DoctorSummary | undefined, probes: DoctorProbeResult[] | undefined): string {
  if (!summary) return 'Diagnostics and live integration probes';
  const parts: string[] = [];
  if (summary.openCritical > 0) parts.push(`${summary.openCritical} critical`);
  if (summary.openWarn > 0) parts.push(`${summary.openWarn} warn`);
  if (parts.length === 0) parts.push('0 open issues');
  if (probes?.length) parts.push(`${probes.filter((p) => p.status === 'ok').length} of ${probes.length} probes passing`);
  parts.push(`${summary.scannedSessions} scanned`);
  return parts.join(' · ');
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-none text-muted transition-transform ${open ? 'rotate-180' : ''}`}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function AudienceTabs({
  tab,
  openOperator,
  openInternal,
  onChange,
}: {
  tab: IncidentAudience;
  openOperator?: number;
  openInternal?: number;
  onChange: (next: IncidentAudience) => void;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    let next: IncidentAudience | undefined;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') next = tab === 'operator' ? 'internal' : 'operator';
    else if (e.key === 'Home') next = 'operator';
    else if (e.key === 'End') next = 'internal';
    if (!next) return;
    e.preventDefault();
    onChange(next);
    document.getElementById(`doctor-tab-${next}`)?.focus();
  };
  const cls = 'focus-ring inline-flex min-h-11 flex-none cursor-pointer items-center gap-2 border-0 border-b-2 border-transparent bg-transparent px-3.5 text-sm font-medium text-muted transition hover:text-ink focus-visible:outline-offset-[-2px] aria-selected:border-accent aria-selected:font-semibold aria-selected:text-ink sm:min-h-10';
  return (
    <div role="tablist" aria-label="Diagnostic views" onKeyDown={onKeyDown} className="flex max-w-full overflow-x-auto border-b border-line [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <button
        id="doctor-tab-operator"
        type="button"
        role="tab"
        aria-selected={tab === 'operator'}
        aria-controls={tab === 'operator' ? 'doctor-panel-operator' : undefined}
        tabIndex={tab === 'operator' ? 0 : -1}
        onClick={() => onChange('operator')}
        className={cls}
      >
        <span>Operator health</span>
        {openOperator !== undefined && openOperator > 0 && <Badge tone="neutral" className="tabular-nums">{openOperator}</Badge>}
      </button>
      <button
        id="doctor-tab-internal"
        type="button"
        role="tab"
        aria-selected={tab === 'internal'}
        aria-controls={tab === 'internal' ? 'doctor-panel-internal' : undefined}
        tabIndex={tab === 'internal' ? 0 : -1}
        onClick={() => onChange('internal')}
        className={cls}
      >
        <span>Internal defects</span>
        {openInternal !== undefined && <Badge tone={openInternal > 0 ? 'warning' : 'neutral'} className="tabular-nums">{openInternal}</Badge>}
      </button>
    </div>
  );
}

function ProbeRow({ p, open, onToggle, onQuickFix }: {
  p: DoctorProbeResult;
  open: boolean;
  onToggle: (name: string) => void;
  onQuickFix: (target: QuickFixTarget) => void;
}) {
  const detailTone = p.status === 'error' ? 'text-danger font-medium' : p.status === 'warn' ? 'text-warning font-medium' : 'text-muted';
  const summary = formatProbeDetail(p);
  const latency = p.latencyMs !== undefined ? `${p.latencyMs} ms` : '—';
  const act = probeAction(p.name);
  const quickFix = parseQuickFixTarget(act, formatProbeName(p.name), `${p.name} ${p.detail}`);
  const actionCls = 'focus-ring inline-flex min-h-11 cursor-pointer items-center rounded-[10px] border border-line bg-surface px-3 text-xs font-medium text-link no-underline hover:bg-soft sm:min-h-[30px] sm:px-2.5';
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(p.name)}
        className="focus-ring grid min-h-11 w-full cursor-pointer grid-cols-[8px_minmax(0,1fr)_auto_18px] items-center gap-3 border-0 bg-transparent px-3.5 py-2.5 text-left text-xs transition hover:bg-soft/40 sm:min-h-[40px] sm:grid-cols-[8px_minmax(0,1.25fr)_92px_minmax(0,1fr)_72px_18px] sm:px-4"
      >
        <span className={`h-2 w-2 rounded-full ${PROBE_DOT[p.status]}`} aria-hidden="true" />
        <span className="min-w-0 truncate font-medium text-ink">{formatProbeName(p.name)}</span>
        <span className="hidden text-ink-2 sm:inline">{PROBE_LABEL[p.status]}</span>
        <span className={`hidden min-w-0 truncate sm:inline ${detailTone}`}>{summary}</span>
        <span className={`text-right font-mono tabular-nums sm:text-muted ${p.status === 'ok' ? 'text-muted' : detailTone}`}>
          <span className="sm:hidden">{p.status === 'ok' && p.latencyMs !== undefined ? latency : summary}</span>
          <span className="hidden sm:inline">{latency}</span>
        </span>
        <Chevron open={open} />
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-line bg-soft/40 px-4 py-3 text-xs">
          <p className="m-0 break-words text-ink-2">{p.detail}</p>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
            <span className="font-mono">{p.name} · {PROBE_LABEL[p.status]}{p.latencyMs !== undefined ? ` · ${latency}` : ''}</span>
            {p.status !== 'ok' && (
              quickFix ? (
                <button type="button" onClick={() => onQuickFix(quickFix)} className={actionCls}>
                  {act.label}
                </button>
              ) : (
                <a href={act.href} className={actionCls}>
                  {act.label}
                </a>
              )
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function shortProbeName(name: string): string {
  const idx = name.indexOf(':');
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function HealthyProbesStrip({ probes, expanded, onToggle }: {
  probes: DoctorProbeResult[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const names = probes.map((p) => shortProbeName(p.name)).join(', ');
  return (
    <li>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="focus-ring flex min-h-11 w-full cursor-pointer items-center gap-2.5 border-0 bg-soft/30 px-3.5 py-2.5 text-left text-xs transition hover:bg-soft/60 sm:min-h-[38px] sm:px-4"
      >
        <span className="h-2 w-2 flex-none rounded-full bg-success" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium text-ink tabular-nums">{`${probes.length} healthy`}</span>
          {' · '}
          <span className="text-muted">{names}</span>
        </span>
        <span className="flex-none text-[11px] font-medium text-muted">
          {expanded ? 'Hide' : 'Show'}
        </span>
        <Chevron open={expanded} />
      </button>
    </li>
  );
}

function ProbesSection({ probes, probing, onProbe, onQuickFix }: {
  probes?: DoctorProbeResult[];
  probing: boolean;
  onProbe: () => void;
  onQuickFix: (target: QuickFixTarget) => void;
}) {
  const [openProbes, setOpenProbes] = useState<ReadonlySet<string>>(() => new Set());
  const [healthyExpanded, setHealthyExpanded] = useState(false);
  const toggleProbe = (name: string) => {
    setOpenProbes((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };
  const attentionProbes = probes ? probes.filter((p) => p.status !== 'ok') : [];
  const healthyProbes = probes ? probes.filter((p) => p.status === 'ok') : [];
  const label = probes ? `${healthyProbes.length} of ${probes.length} passing` : undefined;
  const showColumns = attentionProbes.length > 0 || (healthyExpanded && healthyProbes.length > 0);
  return (
    <Section
      title="Live probes"
      action={
        <div className="flex items-center gap-2">
          {label && <span className="text-xs tabular-nums text-muted">{label}</span>}
          <IconButton size="sm" label="Run probes" disabled={probing} onClick={onProbe}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={probing ? 'animate-spin' : ''}>
              <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
            </svg>
          </IconButton>
        </div>
      }
    >
      {!probes ? (
        <div className="rounded-xl border border-line bg-surface px-4 py-3 text-xs text-muted">
          {probing ? 'Running live probes…' : 'Click refresh to test live integrations.'}
        </div>
      ) : (
        <ListCard>
          {showColumns && (
            <li aria-hidden="true" className="hidden grid-cols-[8px_minmax(0,1.25fr)_92px_minmax(0,1fr)_72px_18px] items-center gap-3 px-4 py-2 text-[11px] font-medium tracking-[0.04em] text-muted uppercase sm:grid">
              <span />
              <span>Service</span>
              <span>Status</span>
              <span>Result</span>
              <span className="text-right">Latency</span>
              <span />
            </li>
          )}
          {attentionProbes.map((p) => (
            <ProbeRow key={p.name} p={p} open={openProbes.has(p.name)} onToggle={toggleProbe} onQuickFix={onQuickFix} />
          ))}
          {healthyProbes.length > 0 && (
            <HealthyProbesStrip
              probes={healthyProbes}
              expanded={healthyExpanded}
              onToggle={() => setHealthyExpanded((v) => !v)}
            />
          )}
          {healthyExpanded && healthyProbes.map((p) => (
            <ProbeRow key={p.name} p={p} open={openProbes.has(p.name)} onToggle={toggleProbe} onQuickFix={onQuickFix} />
          ))}
        </ListCard>
      )}
    </Section>
  );
}

function OperatorCta({ inc, onQuickFix }: { inc: DoctorIncident; onQuickFix: (target: QuickFixTarget) => void }) {
  const act = operatorAction(inc);
  const quickFix = parseQuickFixTarget(act, inc.title, `${inc.tool} ${inc.title} ${inc.sampleExcerpt}`);
  const tone = inc.severity === 'critical'
    ? 'border-0 bg-ink font-semibold text-on-ink hover:bg-ink-2'
    : 'border border-line bg-surface font-medium text-ink-2 hover:bg-soft hover:text-ink';
  const cls = `focus-ring inline-flex min-h-11 flex-none cursor-pointer items-center justify-center rounded-[10px] px-3 text-xs no-underline transition sm:min-h-[30px] sm:px-2.5 ${tone}`;
  if (quickFix) {
    return (
      <button type="button" onClick={() => onQuickFix(quickFix)} className={cls}>
        {act.label}
      </button>
    );
  }
  return <a href={act.href} className={cls}>{act.label}</a>;
}

function FixPrControl({ inc, busy, fixing, onFixPr }: { inc: DoctorIncident; busy: boolean; fixing: boolean; onFixPr: (fp: string) => void }) {
  if (inc.fixSessionKey) {
    return (
      <a
        href={`#/s/${encodeURIComponent(inc.fixSessionKey)}`}
        className="focus-ring inline-flex min-h-11 flex-none items-center gap-1.5 rounded-[10px] border border-accent bg-soft px-3 text-xs font-semibold text-accent-ink no-underline transition hover:bg-surface sm:min-h-[30px] sm:px-2.5"
      >
        <span className="h-1.5 w-1.5 flex-none rounded-full bg-accent" aria-hidden="true" />
        <span>Fix in progress</span>
      </a>
    );
  }
  return (
    <Button
      size="sm"
      variant="primary"
      className="min-h-11 sm:min-h-[30px]"
      disabled={busy || fixing}
      onClick={() => onFixPr(inc.fingerprint)}
    >
      {fixing ? 'Starting…' : 'Open PR to fix'}
    </Button>
  );
}

function IssueEvidence({
  inc,
  loading,
  occurrences,
  busy,
  fixing,
  onFixPr,
  onQuickFix,
  onInvestigate,
  onAck,
}: {
  inc: DoctorIncident;
  loading: boolean;
  occurrences: DoctorOccurrence[];
  busy: boolean;
  fixing: boolean;
  onFixPr: (fp: string) => void;
  onQuickFix: (target: QuickFixTarget) => void;
  onInvestigate: (fp: string) => void;
  onAck: (fp: string, next: IncidentStatus) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5 border-t border-line bg-soft/35 px-4 py-3 text-xs">
      <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-surface p-2.5 font-mono text-[11px] leading-relaxed text-ink-2">
        {inc.sampleExcerpt}
      </pre>
      {loading ? (
        <p className="m-0 text-muted">Loading affected sessions…</p>
      ) : occurrences.length === 0 ? (
        <p className="m-0 text-muted">No recent session occurrences recorded.</p>
      ) : (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">Affected sessions</span>
          {occurrences.slice(0, 6).map((occ, idx) => (
            <div key={`${occ.sessionKey}-${idx}`} className="flex items-baseline justify-between gap-2 py-0.5">
              <a href={`#/s/${encodeURIComponent(occ.sessionKey)}`} className="min-w-0 truncate font-mono text-link hover:underline">
                {occ.sessionKey}
              </a>
              <span className="flex-none text-[11px] text-muted">{occ.tool} · {occ.outcome}</span>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {inc.audience === 'internal'
          ? <FixPrControl inc={inc} busy={busy} fixing={fixing} onFixPr={onFixPr} />
          : <OperatorCta inc={inc} onQuickFix={onQuickFix} />}
        <Button size="sm" variant="secondary" className="min-h-11 sm:min-h-[30px]" disabled={busy} onClick={() => onInvestigate(inc.fingerprint)}>
          Investigate
        </Button>
        {inc.status !== 'acknowledged' && (
          <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-[30px]" disabled={busy} onClick={() => onAck(inc.fingerprint, 'acknowledged')}>
            Acknowledge
          </Button>
        )}
        {inc.status !== 'resolved' ? (
          <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-[30px]" disabled={busy} onClick={() => onAck(inc.fingerprint, 'resolved')}>
            Resolve
          </Button>
        ) : (
          <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-[30px]" disabled={busy} onClick={() => onAck(inc.fingerprint, 'open')}>
            Reopen
          </Button>
        )}
      </div>
    </div>
  );
}

function IssueRow({
  inc,
  isExpanded,
  loadingEvidence,
  occurrences,
  busy,
  fixing,
  onToggle,
  onFixPr,
  onQuickFix,
  onInvestigate,
  onAck,
}: {
  inc: DoctorIncident;
  isExpanded: boolean;
  loadingEvidence: boolean;
  occurrences: DoctorOccurrence[];
  busy: boolean;
  fixing: boolean;
  onToggle: (fp: string) => void;
  onFixPr: (fp: string) => void;
  onQuickFix: (target: QuickFixTarget) => void;
  onInvestigate: (fp: string) => void;
  onAck: (fp: string, next: IncidentStatus) => void;
}) {
  const ageText = relativeAge(inc.lastSeen);
  const countText = `${inc.sessionCount} ${inc.sessionCount === 1 ? 'session' : 'sessions'}${inc.count > inc.sessionCount ? ` · ${inc.count}×` : ''}`;
  const metaText = [countText, ageText].filter(Boolean).join(' · ');
  return (
    <li>
      <div className="flex flex-col gap-2.5 px-3.5 py-3 hover:bg-soft/40 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-4">
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => onToggle(inc.fingerprint)}
          className="focus-ring flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 border-0 bg-transparent p-0 text-left sm:items-center sm:gap-3"
        >
          <span className={`mt-1.5 h-2 w-2 flex-none rounded-full sm:mt-0 ${SEV_DOT[inc.severity] ?? 'bg-muted'}`} aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="break-words text-[14px] font-medium leading-snug text-ink">{inc.title}</span>
              <span className={`text-[11px] font-semibold ${inc.severity === 'critical' ? 'text-danger' : inc.severity === 'warn' ? 'text-warning' : 'text-muted'}`}>
                {SEV_LABEL[inc.severity] ?? inc.severity}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
              <span className="font-mono">{inc.tool}</span>
              <span className="tabular-nums">{metaText}</span>
            </div>
            <div className="mt-0.5 truncate text-xs text-ink-2">{summarizeExcerpt(inc.sampleExcerpt)}</div>
          </div>
          <span className="mt-1 sm:mt-0"><Chevron open={isExpanded} /></span>
        </button>

        <div className="flex flex-wrap items-center gap-1.5 pl-4 sm:flex-none sm:pl-0">
          {inc.audience === 'internal'
            ? <FixPrControl inc={inc} busy={busy} fixing={fixing} onFixPr={onFixPr} />
            : <OperatorCta inc={inc} onQuickFix={onQuickFix} />}
          <div className="hidden sm:block">
            <ActionMenu label={`Actions for ${inc.title}`}>
              <MenuItem onSelect={() => onInvestigate(inc.fingerprint)}>Investigate</MenuItem>
              {inc.status !== 'acknowledged' && <MenuItem onSelect={() => onAck(inc.fingerprint, 'acknowledged')}>Acknowledge</MenuItem>}
              {inc.status !== 'resolved' ? (
                <MenuItem onSelect={() => onAck(inc.fingerprint, 'resolved')}>Resolve</MenuItem>
              ) : (
                <MenuItem onSelect={() => onAck(inc.fingerprint, 'open')}>Reopen</MenuItem>
              )}
            </ActionMenu>
          </div>
        </div>
      </div>

      {isExpanded && (
        <IssueEvidence
          inc={inc}
          loading={loadingEvidence}
          occurrences={occurrences}
          busy={busy}
          fixing={fixing}
          onFixPr={onFixPr}
          onQuickFix={onQuickFix}
          onInvestigate={onInvestigate}
          onAck={onAck}
        />
      )}
    </li>
  );
}

function IncidentsFilterBar({
  statusFilter,
  severityFilter,
  search,
  filtersOpen,
  activeFilterCount,
  onStatusChange,
  onSeverityChange,
  onSearchChange,
}: {
  statusFilter: IncidentStatus;
  severityFilter: SeverityFilter;
  search: string;
  filtersOpen: boolean;
  activeFilterCount: number;
  onStatusChange: (next: IncidentStatus) => void;
  onSeverityChange: (next: SeverityFilter) => void;
  onSearchChange: (next: string) => void;
}) {
  if (filtersOpen) {
    return (
      <div className="mb-2.5 flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3 shadow-card">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div role="group" aria-label="Incident status" className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 text-[11px] font-medium tracking-wider text-muted uppercase">Status</span>
            {STATUS_OPTIONS.map(([val, lbl]) => (
              <ToggleChip key={val} active={statusFilter === val} onToggle={() => onStatusChange(val)}>
                {lbl}
              </ToggleChip>
            ))}
          </div>
          <div role="group" aria-label="Incident severity" className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 text-[11px] font-medium tracking-wider text-muted uppercase">Severity</span>
            {(['all', 'critical', 'warn'] as const).map((sev) => (
              <ToggleChip key={sev} active={severityFilter === sev} onToggle={() => onSeverityChange(sev)}>
                {sev === 'all' ? 'All' : SEV_LABEL[sev]}
              </ToggleChip>
            ))}
          </div>
        </div>
        <Field
          aria-label="Filter issues"
          type="search"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="Search issues…"
          className="w-full"
        />
      </div>
    );
  }
  if (activeFilterCount === 0) return null;
  return (
    <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
      {statusFilter !== 'open' && (
        <FilterChip label={`Status: ${STATUS_LABELS[statusFilter]}`} onRemove={() => onStatusChange('open')} />
      )}
      {severityFilter !== 'all' && (
        <FilterChip label={`Severity: ${SEV_LABEL[severityFilter]}`} onRemove={() => onSeverityChange('all')} />
      )}
      {search.trim() && (
        <FilterChip label={`Search: "${search.trim()}"`} onRemove={() => onSearchChange('')} />
      )}
    </div>
  );
}

function IncidentsPanel({
  audience,
  statusFilter,
  severityFilter,
  search,
  filtersOpen,
  activeFilterCount,
  visible,
  expanded,
  loadingEvidence,
  occurrences,
  busy,
  fixingFp,
  onStatusChange,
  onToggleFilters,
  onSeverityChange,
  onSearchChange,
  onToggleRow,
  onFixPr,
  onQuickFix,
  onInvestigate,
  onAck,
}: {
  audience: IncidentAudience;
  statusFilter: IncidentStatus;
  severityFilter: SeverityFilter;
  search: string;
  filtersOpen: boolean;
  activeFilterCount: number;
  visible: DoctorIncident[];
  expanded: string | null;
  loadingEvidence: boolean;
  occurrences: DoctorOccurrence[];
  busy: boolean;
  fixingFp: string | null;
  onStatusChange: (next: IncidentStatus) => void;
  onToggleFilters: () => void;
  onSeverityChange: (next: SeverityFilter) => void;
  onSearchChange: (next: string) => void;
  onToggleRow: (fp: string) => void;
  onFixPr: (fp: string) => void;
  onQuickFix: (target: QuickFixTarget) => void;
  onInvestigate: (fp: string) => void;
  onAck: (fp: string, next: IncidentStatus) => void;
}) {
  const isInternal = audience === 'internal';
  return (
    <Section
      title={isInternal ? 'Internal defects' : 'Needs attention'}
      action={<FilterButton open={filtersOpen} activeCount={activeFilterCount} onToggle={onToggleFilters} />}
    >
      {isInternal && (
        <p className="mt-0 mb-2.5 px-1 text-xs text-ink-2">
          Server, model, or tool defects — not your configuration. Open a PR to fix and an automated session will prepare a patch for review.
        </p>
      )}
      <IncidentsFilterBar
        statusFilter={statusFilter}
        severityFilter={severityFilter}
        search={search}
        filtersOpen={filtersOpen}
        activeFilterCount={activeFilterCount}
        onStatusChange={onStatusChange}
        onSeverityChange={onSeverityChange}
        onSearchChange={onSearchChange}
      />

      {visible.length === 0 ? (
        <EmptyState
          title={activeFilterCount > 0 ? 'No matching issues' : isInternal ? `No ${statusFilter} internal defects` : `No ${statusFilter} operator issues`}
          detail={activeFilterCount > 0 ? 'Clear filters to see all issues in this view.' : 'Run a healthcheck or scan recent sessions to check for problems.'}
        />
      ) : (
        <ListCard>
          {visible.map((inc) => (
            <IssueRow
              key={inc.fingerprint}
              inc={inc}
              isExpanded={expanded === inc.fingerprint}
              loadingEvidence={loadingEvidence && expanded === inc.fingerprint}
              occurrences={expanded === inc.fingerprint ? occurrences : []}
              busy={busy}
              fixing={fixingFp === inc.fingerprint}
              onToggle={onToggleRow}
              onFixPr={onFixPr}
              onQuickFix={onQuickFix}
              onInvestigate={onInvestigate}
              onAck={onAck}
            />
          ))}
        </ListCard>
      )}
    </Section>
  );
}

export function DoctorPage() {
  const [audienceTab, setAudienceTab] = useState<IncidentAudience>('operator');
  const [statusFilter, setStatusFilter] = useState<IncidentStatus>('open');
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('all');
  const [search, setSearch] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [summary, setSummary] = useState<DoctorSummary>();
  const [incidents, setIncidents] = useState<DoctorIncident[]>([]);
  const [probes, setProbes] = useState<DoctorProbeResult[]>();
  const [probing, setProbing] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [loadingEvidence, setLoadingEvidence] = useState(false);
  const [occurrences, setOccurrences] = useState<DoctorOccurrence[]>([]);
  const inspectSeq = useRef(0);
  const [busy, setBusy] = useState(false);
  const [fixingFp, setFixingFp] = useState<string | null>(null);
  const [quickFixTarget, setQuickFixTarget] = useState<QuickFixTarget | null>(null);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [sum, list] = await Promise.all([getDoctorSummary(), listDoctorIncidents(statusFilter, audienceTab)]);
      setSummary(sum);
      setIncidents(list.incidents);
      setError('');
    } catch (err) {
      setError(errMsg(err));
    }
  }, [statusFilter, audienceTab]);

  useEffect(() => {
    let active = true;
    void Promise.all([getDoctorSummary(), listDoctorIncidents(statusFilter, audienceTab)]).then(
      ([sum, list]) => {
        if (!active) return;
        setSummary(sum);
        setIncidents(list.incidents);
        setError('');
      },
      (err) => { if (active) setError(errMsg(err)); },
    );
    return () => { active = false; };
  }, [statusFilter, audienceTab]);

  const onAudienceChange = (next: IncidentAudience) => {
    setAudienceTab(next);
    setExpanded(null);
    setOccurrences([]);
  };

  const onStatusChange = (next: IncidentStatus) => {
    setStatusFilter(next);
    setExpanded(null);
    setOccurrences([]);
  };

  const onProbe = useCallback(async () => {
    setProbing(true);
    setError('');
    try {
      const res = await runDoctorProbes();
      setProbes(res.probes);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void runDoctorProbes().then(
      (res) => { if (active) setProbes(res.probes); },
      (err) => { if (active) setError(errMsg(err)); },
    ).finally(() => { if (active) setProbing(false); });
    return () => { active = false; };
  }, []);

  const onScan = async () => {
    setBusy(true);
    setError('');
    try {
      await runDoctorScan(50);
      await refresh();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const onInvestigate = async (fingerprint?: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await investigateDoctor(fingerprint);
      location.hash = `#/s/${encodeURIComponent(res.session)}`;
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const onFixPr = async (fp: string) => {
    setFixingFp(fp);
    setError('');
    try {
      const res = await fixDoctorIncidentPr(fp);
      setIncidents((prev) => prev.map((inc) => (inc.fingerprint === fp ? { ...inc, fixSessionKey: res.session } : inc)));
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setFixingFp(null);
    }
  };

  const onToggle = async (fp: string) => {
    if (expanded === fp) { setExpanded(null); setOccurrences([]); return; }
    const seq = ++inspectSeq.current;
    setExpanded(fp);
    setOccurrences([]);
    setLoadingEvidence(true);
    try {
      const detail = await getDoctorIncident(fp);
      if (inspectSeq.current === seq) setOccurrences(detail.occurrences);
    } catch (err) {
      if (inspectSeq.current === seq) setError(errMsg(err));
    } finally {
      if (inspectSeq.current === seq) setLoadingEvidence(false);
    }
  };

  const onAck = async (fp: string, next: IncidentStatus) => {
    setBusy(true);
    try {
      await ackDoctorIncident(fp, next);
      await refresh();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return incidents
      .filter((inc) => {
        if (inc.audience && inc.audience !== audienceTab) return false;
        if (severityFilter !== 'all' && inc.severity !== severityFilter) return false;
        if (q && !`${inc.title} ${inc.tool} ${inc.sampleExcerpt}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .slice()
      .sort((a, b) => (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3) || b.lastSeen - a.lastSeen);
  }, [incidents, audienceTab, severityFilter, search]);

  const activeFilterCount = (statusFilter !== 'open' ? 1 : 0) + (severityFilter !== 'all' ? 1 : 0) + (search.trim() ? 1 : 0);

  return (
    <div className="mx-auto flex w-full max-w-[920px] flex-col gap-5 px-4 pt-4 pb-12 sm:px-6 lg:pt-8">
      <PageHeader
        title="Doctor"
        lead={<span className="tabular-nums">{buildLead(summary, probes)}</span>}
        actions={
          <div className="flex items-center gap-1.5">
            <IconButton size="sm" label="Scan recent sessions" disabled={busy} onClick={() => void onScan()}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
              </svg>
            </IconButton>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void onInvestigate()}>
              Run healthcheck
            </Button>
          </div>
        }
      />

      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}

      <AudienceTabs
        tab={audienceTab}
        openOperator={summary?.openOperator}
        openInternal={summary?.openInternal}
        onChange={onAudienceChange}
      />

      <div
        id={`doctor-panel-${audienceTab}`}
        role="tabpanel"
        aria-labelledby={`doctor-tab-${audienceTab}`}
        className="flex flex-col gap-5"
      >
        <IncidentsPanel
          audience={audienceTab}
          statusFilter={statusFilter}
          severityFilter={severityFilter}
          search={search}
          filtersOpen={filtersOpen}
          activeFilterCount={activeFilterCount}
          visible={visible}
          expanded={expanded}
          loadingEvidence={loadingEvidence}
          occurrences={occurrences}
          busy={busy}
          fixingFp={fixingFp}
          onStatusChange={onStatusChange}
          onToggleFilters={() => setFiltersOpen((v) => !v)}
          onSeverityChange={setSeverityFilter}
          onSearchChange={setSearch}
          onToggleRow={(fp) => void onToggle(fp)}
          onFixPr={(fp) => void onFixPr(fp)}
          onQuickFix={setQuickFixTarget}
          onInvestigate={(fp) => void onInvestigate(fp)}
          onAck={(fp, next) => void onAck(fp, next)}
        />
        {audienceTab === 'operator' && (
          <ProbesSection probes={probes} probing={probing} onProbe={() => void onProbe()} onQuickFix={setQuickFixTarget} />
        )}
      </div>
      {quickFixTarget && (
        <QuickFixModal
          target={quickFixTarget}
          onRecheck={async () => { await Promise.all([onProbe(), refresh()]); }}
          onClose={() => setQuickFixTarget(null)}
        />
      )}
    </div>
  );
}
