import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, EmptyState, PageHeader, Segmented } from '../../ui/index.ts';
import {
  ackDoctorIncident,
  getDoctorIncident,
  getDoctorSummary,
  listDoctorIncidents,
  runDoctorProbes,
  runDoctorScan,
  type DoctorIncident,
  type DoctorOccurrence,
  type DoctorProbeResult,
  type DoctorSummary,
  type IncidentStatus,
} from './api.ts';

const STATUS_OPTIONS: ReadonlyArray<readonly [IncidentStatus, string]> = [
  ['open', 'Open'],
  ['acknowledged', 'Acknowledged'],
  ['resolved', 'Resolved'],
];

const SEV_BADGE: Record<string, string> = {
  critical: 'bg-danger-bg text-danger',
  warn: 'bg-warn-bg text-warn',
  info: 'bg-soft text-ink-2',
};

const PROBE_BADGE: Record<string, string> = {
  ok: 'bg-success-bg text-success',
  warn: 'bg-warn-bg text-warn',
  error: 'bg-danger-bg text-danger',
  na: 'bg-soft text-muted',
};

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function DoctorPage() {
  const [statusFilter, setStatusFilter] = useState<IncidentStatus>('open');
  const [summary, setSummary] = useState<DoctorSummary>();
  const [incidents, setIncidents] = useState<DoctorIncident[]>([]);
  const [probes, setProbes] = useState<DoctorProbeResult[]>();
  const [expanded, setExpanded] = useState<string | null>(null);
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

  const onProbe = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await runDoctorProbes();
      setProbes(res.probes);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const onInspect = async (fp: string) => {
    if (expanded === fp) { setExpanded(null); setOccurrences([]); return; }
    const seq = ++inspectSeq.current;
    setExpanded(fp);
    setOccurrences([]);
    try {
      const detail = await getDoctorIncident(fp);
      if (inspectSeq.current === seq) setOccurrences(detail.occurrences);
    } catch (err) {
      if (inspectSeq.current === seq) setError(errMsg(err));
    }
  };

  const onAck = async (fp: string, next: IncidentStatus) => {
    try {
      await ackDoctorIncident(fp, next);
      await refresh();
    } catch (err) {
      setError(errMsg(err));
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
      <PageHeader
        title="Doctor"
        lead={summary ? `${summary.scannedSessions} sessions scanned · ${summary.openCritical} critical · ${summary.openWarn} warn · ${summary.silentSuccessSessions} silent successes` : 'Session tool and connection diagnostics'}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" disabled={busy} onClick={() => void onProbe()}>Run probes</Button>
            <Button variant="primary" disabled={busy} onClick={() => void onScan()}>Scan recent</Button>
          </div>
        }
      />

      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}

      {probes && (
        <Card className="flex flex-wrap gap-2 p-3.5">
          {probes.map((p) => (
            <div key={p.name} className="flex items-center gap-2 rounded-lg bg-soft px-2.5 py-1.5 text-xs">
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium uppercase ${PROBE_BADGE[p.status]}`}>{p.status}</span>
              <span className="font-medium text-ink">{p.name}</span>
              <span className="text-muted">{p.detail}</span>
            </div>
          ))}
        </Card>
      )}

      <Segmented label="Incident status" value={statusFilter} onChange={setStatusFilter} options={STATUS_OPTIONS} />

      {incidents.length === 0 ? (
        <EmptyState title={`No ${statusFilter} incidents`} detail="Run a scan to inspect recent completed sessions, or run probes to test live connections." />
      ) : (
        <div className="flex flex-col gap-2.5">
          {incidents.map((inc) => (
            <Card key={inc.fingerprint} className="flex flex-col gap-2 p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium uppercase ${SEV_BADGE[inc.severity]}`}>{inc.severity}</span>
                  <span className="text-sm font-medium text-ink">{inc.title}</span>
                  <span className="rounded bg-soft px-1.5 py-0.5 font-mono text-[11px] text-muted">{inc.category}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button variant="ghost" onClick={() => void onInspect(inc.fingerprint)}>{expanded === inc.fingerprint ? 'Hide evidence' : 'Evidence'}</Button>
                  {inc.status !== 'acknowledged' && <Button variant="secondary" onClick={() => void onAck(inc.fingerprint, 'acknowledged')}>Ack</Button>}
                  {inc.status !== 'resolved' && <Button variant="secondary" onClick={() => void onAck(inc.fingerprint, 'resolved')}>Resolve</Button>}
                  {inc.status !== 'open' && <Button variant="secondary" onClick={() => void onAck(inc.fingerprint, 'open')}>Reopen</Button>}
                </div>
              </div>
              <p className="m-0 font-mono text-xs text-ink-2">{inc.sampleExcerpt}</p>
              <p className="m-0 text-xs text-muted">
                {inc.count} occurrence{inc.count === 1 ? '' : 's'} across {inc.sessionCount} session{inc.sessionCount === 1 ? '' : 's'}
                {inc.silentSuccessCount > 0 ? ` · ${inc.silentSuccessCount} silent success` : ''}
              </p>
              {expanded === inc.fingerprint && occurrences.length > 0 && (
                <div className="mt-1 flex flex-col gap-1.5 border-t border-line pt-2">
                  {occurrences.map((o, i) => (
                    <div key={`${o.sessionKey}-${i}`} className="rounded-lg bg-soft px-2.5 py-1.5 text-xs">
                      <a href={`#/s/${encodeURIComponent(o.sessionKey)}`} className="font-mono text-link hover:underline">{o.sessionKey}</a>
                      <span className="ml-2 text-muted">{o.outcome} · {o.tool}</span>
                      <p className="mt-0.5 mb-0 font-mono text-[11px] text-ink-2">{o.excerpt}</p>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
