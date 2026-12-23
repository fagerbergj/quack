import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActionMenu,
  Button,
  EmptyState,
  Field,
  FilterButton,
  IconButton,
  ListCard,
  MenuItem,
  PageHeader,
  Section,
  Segmented,
  ToggleChip,
} from '../../ui/index.ts';
import {
  ackDoctorIncident,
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
  type IncidentStatus,
} from './api.ts';

type SeverityFilter = 'all' | 'critical' | 'warn';

const STATUS_OPTIONS: ReadonlyArray<readonly [IncidentStatus, string]> = [
  ['open', 'Open'],
  ['acknowledged', 'Acknowledged'],
  ['resolved', 'Resolved'],
];

const SEV_DOT: Record<string, string> = {
  critical: 'bg-danger',
  warn: 'bg-warning',
  info: 'bg-muted',
};

const SEV_LABEL: Record<string, string> = {
  critical: 'Critical',
  warn: 'Warn',
  info: 'Info',
};

const PROBE_DOT: Record<DoctorProbeResult['status'], string> = {
  ok: 'bg-success',
  warn: 'bg-warning',
  error: 'bg-danger',
  na: 'bg-muted',
};

const PROBE_LABEL: Record<DoctorProbeResult['status'], string> = {
  ok: 'Healthy',
  warn: 'Degraded',
  error: 'Error',
  na: 'Unconfigured',
};

const PROBE_NAMES: Record<string, string> = {
  'provider:local': 'Local models',
  'provider:clef': 'Clef decision model',
  'env:exa': 'Exa web search',
  'env:github': 'GitHub',
  'env:google': 'Google',
  'env:remarkable': 'reMarkable',
};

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

const PROBE_LINKS: Record<string, string> = {
  'env:exa': '#/settings/extensions/research?field=exaApiKey',
  'env:github': '#/settings/extensions/github?field=appId',
  'env:google': '#/settings/extensions/google?field=clientId',
  'env:remarkable': '#/settings/extensions/remarkable?field=url',
};

function probeSettingsHref(name: string): string {
  if (Object.hasOwn(PROBE_LINKS, name)) return PROBE_LINKS[name]!;
  if (name.startsWith('provider:')) return '#/settings/models';
  return '#/settings';
}

function incidentSettingsHref(inc: DoctorIncident): string | undefined {
  if (inc.tool === 'web_search' || inc.category === 'quota') return '#/settings/extensions/research?field=exaApiKey';
  if (inc.tool.startsWith('gmail_') || inc.tool.startsWith('calendar_')) return '#/settings/extensions/google';
  if (inc.category === 'model_fault') return '#/settings/models';
  if (inc.category === 'auth' || inc.category === 'connection') return '#/settings/secrets';
  return undefined;
}

const EXCERPT_RULES: ReadonlyArray<[RegExp, (m: RegExpExecArray) => string]> = [
  [/author identity unknown/i, () => 'Git user.name and user.email are not configured in the sandbox.'],
  [/(?:\/bin\/bash|bash|sh):(?:\s*line\s+\d+:)?\s*([a-z0-9._-]+:\s*command not found)/i, (m) => m[1]!],
  [/Error \[ERR_MODULE_NOT_FOUND\]:\s*([^\n]+)/i, (m) => m[1]!.replace(/\s+imported from\b.*$/, '')],
  [/^Not delivered;\s*([a-z0-9._-]+)\s+v\d+:\s*(\d+%)\s*(?:\([^)]*\))?\s*(?:,\s*)?(.*)$/i, (m) => `${m[1]!} scored ${m[2]!}${m[3] ? ` — ${m[3]}` : ''}`],
  [/^([a-z][a-z0-9._-]+\.[a-z0-9._-]+)\s+v\d+:\s*(\d+%)\s*(?:\([^)]*\))?,?\s*failed:\s*(?:-\s*)?(.*)$/i, (m) => `Scored ${m[2]!} — ${m[3]!.replace(/^missed\s+[a-z0-9._-]+\s*(?:\([^)]*\))?:\s*/i, '')}`],
  [/^Traceback \(most recent call last\):[\s\S]*?([A-Za-z_][\w.]*(?:Error|Exception):\s*[^\n]+)$/, (m) => m[1]!],
  [/^Traceback \(most recent call last\):/, () => 'Python script raised an unhandled exception (expand for traceback).'],
];

export function summarizeExcerpt(raw: string): string {
  const cleaned = raw.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/\s+/g, ' ').trim();
  for (const [re, format] of EXCERPT_RULES) {
    const m = re.exec(cleaned);
    if (m) return format(m).trim();
  }
  return cleaned;
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function relativeAge(ts: number): string {
  if (!ts) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

function ProbesSection({ probes, probing, onProbe }: { probes?: DoctorProbeResult[]; probing: boolean; onProbe: () => void }) {
  const passing = probes ? probes.filter((p) => p.status === 'ok').length : 0;
  const label = probes ? `${passing} of ${probes.length} passing` : undefined;
  return (
    <Section
      title="Probes"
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
        <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
          {/* Desktop hairline table */}
          <table className="hidden w-full border-collapse text-left text-xs sm:table">
            <thead>
              <tr className="border-b border-line text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                <th className="px-4 py-2 font-medium">Service</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Detail</th>
                <th className="px-4 py-2 text-right font-medium">Latency</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {probes.map((p) => (
                <tr key={p.name} className="hover:bg-soft/40">
                  <td className="px-4 py-2 font-medium text-ink" title={p.name}>
                    <span className="inline-flex items-center gap-2">
                      <span className={`h-2 w-2 flex-none rounded-full ${PROBE_DOT[p.status]}`} />
                      {formatProbeName(p.name)}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-ink-2">{PROBE_LABEL[p.status]}</td>
                  <td title={p.detail} className={`px-3 py-2 ${p.status === 'error' ? 'text-danger' : p.status === 'warn' ? 'text-warning' : 'text-muted'}`}>
                    <span>{formatProbeDetail(p)}</span>
                    {p.status !== 'ok' && (
                      <a href={probeSettingsHref(p.name)} className="ml-2 font-medium text-link no-underline hover:underline">
                        Configure
                      </a>
                    )}
                  </td>
                  <td className="px-4 py-2 text-right font-mono tabular-nums text-muted">
                    {p.latencyMs !== undefined ? `${p.latencyMs} ms` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Mobile compact rows: 1 line for healthy, 2nd line only for degraded/error */}
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0 sm:hidden">
            {probes.map((p) => (
              <li key={p.name} className="flex flex-col gap-0.5 px-3.5 py-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span title={p.name} className="inline-flex min-w-0 items-center gap-2 font-medium text-ink">
                    <span className={`h-2 w-2 flex-none rounded-full ${PROBE_DOT[p.status]}`} />
                    <span className="truncate">{formatProbeName(p.name)}</span>
                  </span>
                  <span className="flex-none font-mono tabular-nums text-muted">
                    {p.latencyMs !== undefined ? `${p.latencyMs} ms` : '—'}
                  </span>
                </div>
                {p.status !== 'ok' && (
                  <p title={p.detail} className={`m-0 flex items-center justify-between gap-2 pl-4 text-[11px] ${p.status === 'error' ? 'text-danger' : p.status === 'warn' ? 'text-warning' : 'text-muted'}`}>
                    <span className="min-w-0 truncate">{formatProbeDetail(p)}</span>
                    <a href={probeSettingsHref(p.name)} className="flex-none font-medium text-link no-underline hover:underline">Configure</a>
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}

function IssueEvidence({
  inc,
  loading,
  occurrences,
  busy,
  onInvestigate,
  onAck,
}: {
  inc: DoctorIncident;
  loading: boolean;
  occurrences: DoctorOccurrence[];
  busy: boolean;
  onInvestigate: (fp: string) => void;
  onAck: (fp: string, next: IncidentStatus) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5 border-t border-line bg-soft/35 px-4 py-3 text-xs">
      <pre className="m-0 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-surface p-2.5 font-mono text-[11px] leading-relaxed text-ink-2">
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
              <a href={`#/s/${encodeURIComponent(occ.sessionKey)}`} className="truncate font-mono text-link hover:underline">
                {occ.sessionKey}
              </a>
              <span className="flex-none text-[11px] text-muted">{occ.tool} · {occ.outcome}</span>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {incidentSettingsHref(inc) && (
          <a
            href={incidentSettingsHref(inc)}
            className="focus-ring inline-flex min-h-8 items-center rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-link no-underline hover:bg-soft"
          >
            Configure
          </a>
        )}
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => onInvestigate(inc.fingerprint)}>
          Investigate
        </Button>
        {inc.status !== 'acknowledged' && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAck(inc.fingerprint, 'acknowledged')}>
            Acknowledge
          </Button>
        )}
        {inc.status !== 'resolved' ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAck(inc.fingerprint, 'resolved')}>
            Resolve
          </Button>
        ) : (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAck(inc.fingerprint, 'open')}>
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
  onToggle,
  onInvestigate,
  onAck,
}: {
  inc: DoctorIncident;
  isExpanded: boolean;
  loadingEvidence: boolean;
  occurrences: DoctorOccurrence[];
  busy: boolean;
  onToggle: (fp: string) => void;
  onInvestigate: (fp: string) => void;
  onAck: (fp: string, next: IncidentStatus) => void;
}) {
  const ageText = relativeAge(inc.lastSeen);
  const countText = `${inc.sessionCount} ${inc.sessionCount === 1 ? 'session' : 'sessions'}${inc.count > inc.sessionCount ? ` · ${inc.count}×` : ''}`;
  return (
    <li>
      <div className="flex items-start justify-between gap-2 px-3.5 py-3 hover:bg-soft/40 sm:items-center sm:px-4">
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => onToggle(inc.fingerprint)}
          className="focus-ring flex min-w-0 flex-1 cursor-pointer flex-col gap-1 border-0 bg-transparent p-0 text-left sm:flex-row sm:items-center sm:gap-3"
        >
          {/* Mobile top meta line */}
          <div className="flex w-full items-center justify-between gap-2 text-[11px] sm:hidden">
            <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
              <span className={`h-2 w-2 flex-none rounded-full ${SEV_DOT[inc.severity] ?? 'bg-muted'}`} />
              <span>{SEV_LABEL[inc.severity] ?? inc.severity}</span>
              <span className="font-mono text-muted">{inc.tool}</span>
            </span>
            <span className="tabular-nums text-muted">{[countText, ageText].filter(Boolean).join(' · ')}</span>
          </div>

          {/* Desktop severity dot */}
          <span className={`hidden h-2 w-2 flex-none rounded-full sm:inline-block ${SEV_DOT[inc.severity] ?? 'bg-muted'}`} title={SEV_LABEL[inc.severity]} />

          {/* Title + 1-line clamped summary */}
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-medium leading-snug text-ink">{inc.title}</div>
            <div className="mt-0.5 truncate text-xs text-muted">{summarizeExcerpt(inc.sampleExcerpt)}</div>
          </div>

          {/* Desktop right metadata */}
          <div className="hidden flex-none items-center gap-3 text-xs sm:flex">
            <span className="font-mono text-muted">{inc.tool}</span>
            <span className="tabular-nums text-muted">{[countText, ageText].filter(Boolean).join(' · ')}</span>
          </div>
        </button>

        {/* Quiet row menu (visible on desktop; mobile also has full actions inside expansion) */}
        <div className="hidden flex-none items-center gap-1 sm:flex">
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

      {isExpanded && (
        <IssueEvidence
          inc={inc}
          loading={loadingEvidence}
          occurrences={occurrences}
          busy={busy}
          onInvestigate={onInvestigate}
          onAck={onAck}
        />
      )}
    </li>
  );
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

export function DoctorPage() {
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
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [sum, list] = await Promise.all([getDoctorSummary(), listDoctorIncidents(statusFilter)]);
      setSummary(sum);
      setIncidents(list.incidents);
      setError('');
    } catch (err) {
      setError(errMsg(err));
    }
  }, [statusFilter]);

  useEffect(() => {
    let active = true;
    void Promise.all([getDoctorSummary(), listDoctorIncidents(statusFilter)]).then(
      ([sum, list]) => {
        if (!active) return;
        setSummary(sum);
        setIncidents(list.incidents);
        setError('');
      },
      (err) => { if (active) setError(errMsg(err)); },
    );
    return () => { active = false; };
  }, [statusFilter]);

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
    return incidents.filter((inc) => {
      if (severityFilter !== 'all' && inc.severity !== severityFilter) return false;
      if (q && !`${inc.title} ${inc.tool} ${inc.sampleExcerpt}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [incidents, severityFilter, search]);

  const activeFilterCount = (severityFilter !== 'all' ? 1 : 0) + (search.trim() ? 1 : 0);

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

      <ProbesSection probes={probes} probing={probing} onProbe={() => void onProbe()} />

      <Section
        title="Issues"
        action={
          <div className="flex items-center gap-2">
            <Segmented label="Incident status" value={statusFilter} onChange={setStatusFilter} options={STATUS_OPTIONS} />
            <FilterButton open={filtersOpen} activeCount={activeFilterCount} onToggle={() => setFiltersOpen((v) => !v)} />
          </div>
        }
      >
        {filtersOpen && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface p-3">
            <div className="flex items-center gap-1.5">
              {(['all', 'critical', 'warn'] as const).map((sev) => (
                <ToggleChip key={sev} active={severityFilter === sev} onToggle={() => setSeverityFilter(sev)}>
                  {sev === 'all' ? 'All' : SEV_LABEL[sev]}
                </ToggleChip>
              ))}
            </div>
            <Field
              aria-label="Filter issues"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search issues…"
              className="min-w-[180px] flex-1"
            />
          </div>
        )}

        {visible.length === 0 ? (
          <EmptyState
            title={activeFilterCount > 0 ? 'No matching issues' : `No ${statusFilter} issues`}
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
                onToggle={(fp) => void onToggle(fp)}
                onInvestigate={(fp) => void onInvestigate(fp)}
                onAck={(fp, next) => void onAck(fp, next)}
              />
            ))}
          </ListCard>
        )}
      </Section>
    </div>
  );
}
