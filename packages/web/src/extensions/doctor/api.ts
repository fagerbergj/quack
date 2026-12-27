import { apiFetch, json } from '../../api.ts';

export type CheckGroup = 'config' | 'integrations' | 'models' | 'runtime';
export type OverallStatus = 'healthy' | 'degraded' | 'unhealthy';
export type DiagnosisOutcome = 'still_failing' | 'cleared' | 'inconclusive';

export interface EvidenceItem {
  label: string;
  value: string;
}

export interface Action {
  type: 'open_settings' | 'retest' | 'cleanup' | 'open_fix_pr' | 'dismiss';
  label: string;
  settingsPath?: string;
  checkId?: string;
  signalId?: string;
}

export interface Diagnosis {
  outcome: DiagnosisOutcome;
  checkupId?: string;
  summary: string;
  recommendation: string;
  investigatedAt: string;
}

export interface Counts {
  checksTotal: number;
  passing: number;
  warning: number;
  failing: number;
  skipped: number;
  activeSignals: number;
  criticalSignals: number;
  warningSignals: number;
}

export interface CheckItem {
  id: string;
  name: string;
  group: CheckGroup;
  status: 'passing' | 'warning' | 'failing' | 'skipped';
  title: string;
  whyItMatters?: string;
  passingDetail?: string;
  checkedAt: string;
  durationMs?: number;
  evidence?: EvidenceItem[];
  actions: Action[];
  diagnosis?: Diagnosis;
  cleanup?: { reclaimableBytes: number; targetCount: number };
}

export interface Signal {
  id: string;
  fingerprint: string;
  kind: string;
  title: string;
  whyItMatters: string;
  severity: 'critical' | 'warning';
  state: 'active' | 'dismissed' | 'resolved';
  source: string;
  subjectId?: string;
  subjectType?: string;
  httpStatus?: number;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrenceCount: number;
  evidence?: EvidenceItem[];
  actions: Action[];
  diagnosis?: Diagnosis;
  dismissedAt?: string;
  resolvedAt?: string;
}

export interface ActiveCheckup {
  id: string;
  status: 'queued' | 'running';
  trigger: 'manual' | 'scheduled';
  startedAt: string;
  sessionKey?: string;
}

export interface ActiveCleanup {
  id: string;
  previewId: string;
  checkId: string;
  status: 'queued' | 'running';
  totalTargets: number;
  completedTargets: number;
  totalBytes: number;
  reclaimedBytes: number;
  startedAt: string;
}

export interface HealthSnapshot {
  snapshotId: string;
  runId?: string;
  checkedAt: string;
  overallStatus: OverallStatus;
  counts: Counts;
  checks: CheckItem[];
  activeSignals: Signal[];
  activeRun?: { id: string; status: 'queued' | 'running'; trigger: 'manual' | 'scheduled'; startedAt: string };
  activeCheckup?: ActiveCheckup;
  activeCleanup?: ActiveCleanup;
}

export interface Run {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  trigger: 'manual' | 'scheduled';
  startedAt: string;
  completedAt?: string;
  snapshotId?: string;
  error?: string;
}

export interface RetestResult {
  check: CheckItem;
  overallStatus: OverallStatus;
  counts: Counts;
  checkedAt: string;
  snapshotId?: string;
}

export interface SignalList {
  items: Signal[];
  nextCursor: string | null;
}

export interface DismissSignalResult {
  signal: Signal;
  overallStatus: OverallStatus;
  counts: Counts;
  checkedAt?: string;
  snapshotId?: string;
}

export interface CleanupTarget {
  id: string;
  path: string;
  kind: 'eval-sessions' | 'session-workdir' | 'other';
  bytes: number;
  reason: string;
  lastUsedAt?: string;
}

export interface CleanupPreview {
  id: string;
  checkId: string;
  expiresAt: string;
  targets: CleanupTarget[];
  totalBytes: number;
}

export interface CleanupJob {
  id: string;
  previewId: string;
  checkId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  totalTargets: number;
  completedTargets: number;
  totalBytes: number;
  reclaimedBytes: number;
  deleted: CleanupTarget[];
  failed?: Array<{ id: string; reason: string }>;
  startedAt: string;
  completedAt?: string;
  check?: CheckItem;
  overallStatus?: OverallStatus;
  counts?: Counts;
  checkedAt?: string;
  snapshotId?: string;
  error?: string;
}

export interface Checkup {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  trigger: 'manual' | 'scheduled';
  scope: { checkIds?: string[]; signalIds?: string[] };
  startedAt: string;
  completedAt?: string;
  sessionKey?: string;
  summary?: string;
  results?: Array<{
    subjectType: 'check' | 'signal';
    checkId?: string;
    signalId?: string;
    diagnosis: Diagnosis;
    investigatedAt: string;
  }>;
  error?: string;
}

export interface DoctorReportData {
  generatedAt: string;
  overallStatus: OverallStatus;
  summary: string;
  counts: Counts;
  results: Array<{
    subjectType: 'check' | 'signal';
    subjectId: string;
    name: string;
    outcome: DiagnosisOutcome;
    summary: string;
    recommendation: string;
  }>;
}

export const GROUP_ORDER: readonly CheckGroup[] = ['config', 'integrations', 'models', 'runtime'];

export const GROUP_LABELS: Record<CheckGroup, string> = {
  config: 'Config & Secrets',
  integrations: 'Integrations & Auth',
  models: 'Models & Inference',
  runtime: 'Runtime & Storage',
};

export function groupLabelForSignal(sig: Signal): string {
  if (sig.subjectId?.startsWith('models.') || sig.source === 'provider') return GROUP_LABELS.models;
  if (sig.subjectId?.startsWith('integrations.') || sig.source === 'webhook') return GROUP_LABELS.integrations;
  if (sig.subjectId?.startsWith('config.')) return GROUP_LABELS.config;
  return GROUP_LABELS.runtime;
}

const BYTE_UNITS: ReadonlyArray<readonly [number, string]> = [[1e9, 'GB'], [1e6, 'MB'], [1e3, 'KB']];

export function formatBytes(bytes: number): string {
  for (const [scale, unit] of BYTE_UNITS) if (bytes >= scale) return `${(bytes / scale).toFixed(1)} ${unit}`;
  return `${bytes} B`;
}

export function relativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return diffDays === 1 ? 'yesterday' : `${diffDays}d ago`;
}

export const parseDoctorReport = (content?: string): DoctorReportData | undefined => {
  if (!content) return undefined;
  try {
    const parsed = JSON.parse(content) as DoctorReportData;
    return parsed && typeof parsed === 'object' && typeof parsed.overallStatus === 'string' && Array.isArray(parsed.results)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
};

export class DoctorApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readOrThrow<T>(res: Response): Promise<T> {
  if (res.ok) return (await res.json()) as T;
  const body = (await res.json().catch(() => null)) as { detail?: string; error?: string; code?: string } | null;
  throw new DoctorApiError(res.status, body?.detail ?? body?.error ?? `HTTP ${res.status}`, body?.code);
}

export type StatusLoad = { state: 'ok'; snapshot: HealthSnapshot } | { state: 'empty' };

export async function getDoctorStatus(): Promise<StatusLoad> {
  const res = await apiFetch('apps/doctor/status');
  if (res.status === 503) return { state: 'empty' };
  return { state: 'ok', snapshot: await readOrThrow<HealthSnapshot>(res) };
}

export const createDoctorRun = async (): Promise<Run> =>
  readOrThrow<Run>(await apiFetch('apps/doctor/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ trigger: 'manual' }),
  }));

export const getDoctorRun = async (runId: string): Promise<Run> =>
  json(await apiFetch(`apps/doctor/runs/${encodeURIComponent(runId)}`));

export const retestDoctorCheck = async (checkId: string): Promise<RetestResult> =>
  readOrThrow<RetestResult>(await apiFetch(`apps/doctor/checks/${encodeURIComponent(checkId)}/retest`, { method: 'POST' }));

export async function listDoctorSignals(opts: { state?: 'active' | 'dismissed' | 'resolved' | 'all'; cursor?: string; limit?: number } = {}): Promise<SignalList> {
  const params = new URLSearchParams();
  if (opts.state) params.set('state', opts.state);
  if (opts.cursor) params.set('cursor', opts.cursor);
  if (opts.limit) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return json(await apiFetch(`apps/doctor/signals${qs ? `?${qs}` : ''}`));
}

export const dismissDoctorSignal = async (signalId: string, note?: string): Promise<DismissSignalResult> =>
  readOrThrow<DismissSignalResult>(await apiFetch(`apps/doctor/signals/${encodeURIComponent(signalId)}/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(note ? { note } : {}),
  }));

export const previewDoctorCleanup = async (checkId = 'runtime.disk'): Promise<CleanupPreview> =>
  readOrThrow<CleanupPreview>(await apiFetch('apps/doctor/cleanups/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ checkId }),
  }));

export const confirmDoctorCleanup = async (previewId: string, targetIds: string[]): Promise<CleanupJob> =>
  readOrThrow<CleanupJob>(await apiFetch(`apps/doctor/cleanups/${encodeURIComponent(previewId)}/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetIds }),
  }));

export const getDoctorCleanupJob = async (jobId: string): Promise<CleanupJob> =>
  readOrThrow<CleanupJob>(await apiFetch(`apps/doctor/cleanups/jobs/${encodeURIComponent(jobId)}`));

export const createDoctorCheckup = async (): Promise<Checkup> =>
  readOrThrow<Checkup>(await apiFetch('apps/doctor/checkups', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ trigger: 'manual' }),
  }));

export const getDoctorCheckup = async (checkupId: string): Promise<Checkup> =>
  json(await apiFetch(`apps/doctor/checkups/${encodeURIComponent(checkupId)}`));
