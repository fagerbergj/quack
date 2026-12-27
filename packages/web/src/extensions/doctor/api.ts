import { ApiError, createClient, json } from '../../api.ts';
import { formatBytes } from '../../format.ts';

export { ApiError as DoctorApiError, formatBytes };

const api = createClient('apps/doctor');
const enc = encodeURIComponent;

export type CheckGroup = 'config' | 'integrations' | 'models' | 'runtime';
export type OverallStatus = 'healthy' | 'degraded' | 'unhealthy';
export type DiagnosisOutcome = 'still_failing' | 'cleared' | 'inconclusive';

export interface EvidenceItem { label: string; value: string }
export interface Action {
  type: 'open_settings' | 'retest' | 'cleanup' | 'open_fix_pr' | 'dismiss';
  label: string; settingsPath?: string; checkId?: string; signalId?: string;
}
export interface Diagnosis { outcome: DiagnosisOutcome; checkupId?: string; summary: string; recommendation: string; investigatedAt: string }
export interface Counts {
  checksTotal: number; passing: number; warning: number; failing: number; skipped: number;
  activeSignals: number; criticalSignals: number; warningSignals: number;
}
export interface CheckItem {
  id: string; name: string; group: CheckGroup; status: 'passing' | 'warning' | 'failing' | 'skipped';
  title: string; whyItMatters?: string; passingDetail?: string; checkedAt: string; durationMs?: number;
  evidence?: EvidenceItem[]; actions: Action[]; diagnosis?: Diagnosis;
  cleanup?: { reclaimableBytes: number; targetCount: number };
}
export interface Signal {
  id: string; fingerprint: string; kind: string; title: string; whyItMatters: string;
  severity: 'critical' | 'warning'; state: 'active' | 'dismissed' | 'resolved'; source: string;
  subjectId?: string; subjectType?: string; httpStatus?: number;
  firstSeenAt: string; lastSeenAt: string; occurrenceCount: number;
  evidence?: EvidenceItem[]; actions: Action[]; diagnosis?: Diagnosis; dismissedAt?: string; resolvedAt?: string;
}
export interface ActiveCheckup { id: string; status: 'queued' | 'running'; trigger: 'manual' | 'scheduled'; startedAt: string; sessionKey?: string }
export interface ActiveCleanup {
  id: string; previewId: string; checkId: string; status: 'queued' | 'running';
  totalTargets: number; completedTargets: number; totalBytes: number; reclaimedBytes: number; startedAt: string;
}
export interface HealthSnapshot {
  snapshotId: string; runId?: string; checkedAt: string; overallStatus: OverallStatus;
  counts: Counts; checks: CheckItem[]; activeSignals: Signal[];
  activeRun?: { id: string; status: 'queued' | 'running'; trigger: 'manual' | 'scheduled'; startedAt: string };
  activeCheckup?: ActiveCheckup; activeCleanup?: ActiveCleanup;
}
export interface Run { id: string; status: 'queued' | 'running' | 'completed' | 'failed'; trigger: 'manual' | 'scheduled'; startedAt: string; completedAt?: string; snapshotId?: string; error?: string }
export interface RetestResult { check: CheckItem; overallStatus: OverallStatus; counts: Counts; checkedAt: string; snapshotId?: string }
export interface SignalList { items: Signal[]; nextCursor: string | null }
export interface DismissSignalResult { signal: Signal; overallStatus: OverallStatus; counts: Counts; checkedAt?: string; snapshotId?: string }
export interface CleanupTarget { id: string; path: string; kind: 'eval-sessions' | 'session-workdir' | 'other'; bytes: number; reason: string; lastUsedAt?: string }
export interface CleanupPreview { id: string; checkId: string; expiresAt: string; targets: CleanupTarget[]; totalBytes: number }
export interface CleanupJob extends Omit<ActiveCleanup, 'status'> {
  status: 'queued' | 'running' | 'completed' | 'failed';
  deleted: CleanupTarget[]; failed?: Array<{ id: string; reason: string }>; completedAt?: string;
  check?: CheckItem; overallStatus?: OverallStatus; counts?: Counts; checkedAt?: string; snapshotId?: string; error?: string;
}
export interface Checkup {
  id: string; status: 'queued' | 'running' | 'completed' | 'failed'; trigger: 'manual' | 'scheduled';
  scope: { checkIds?: string[]; signalIds?: string[] }; startedAt: string; completedAt?: string;
  sessionKey?: string; summary?: string;
  results?: Array<{ subjectType: 'check' | 'signal'; checkId?: string; signalId?: string; diagnosis: Diagnosis; investigatedAt: string }>;
  error?: string;
}
export interface DoctorReportData {
  generatedAt: string; overallStatus: OverallStatus; summary: string; counts: Counts;
  results: Array<{ subjectType: 'check' | 'signal'; subjectId: string; name: string; outcome: DiagnosisOutcome; summary: string; recommendation: string }>;
}

export const GROUP_ORDER: readonly CheckGroup[] = ['config', 'integrations', 'models', 'runtime'];
export const GROUP_LABELS: Record<CheckGroup, string> = {
  config: 'Config & Secrets', integrations: 'Integrations & Auth', models: 'Models & Inference', runtime: 'Runtime & Storage',
};

export function groupLabelForSignal(sig: Signal): string {
  if (sig.subjectId?.startsWith('models.') || sig.source === 'provider') return GROUP_LABELS.models;
  if (sig.subjectId?.startsWith('integrations.') || sig.source === 'webhook') return GROUP_LABELS.integrations;
  if (sig.subjectId?.startsWith('config.')) return GROUP_LABELS.config;
  return GROUP_LABELS.runtime;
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
    return parsed && typeof parsed === 'object' && typeof parsed.overallStatus === 'string' && Array.isArray(parsed.results) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export type StatusLoad = { state: 'ok'; snapshot: HealthSnapshot } | { state: 'empty' };

export async function getDoctorStatus(): Promise<StatusLoad> {
  const res = await api.raw('/status');
  if (res.status === 503) return { state: 'empty' };
  return { state: 'ok', snapshot: await json<HealthSnapshot>(res) };
}

export const createDoctorRun = () => api.post<Run>('/runs', { trigger: 'manual' });
export const getDoctorRun = (runId: string) => api.get<Run>(`/runs/${enc(runId)}`);
export const retestDoctorCheck = (checkId: string) => api.post<RetestResult>(`/checks/${enc(checkId)}/retest`);
export const listDoctorSignals = (opts: { state?: 'active' | 'dismissed' | 'resolved' | 'all'; cursor?: string; limit?: number } = {}) =>
  api.get<SignalList>('/signals', opts);
export const dismissDoctorSignal = (signalId: string, note?: string) => api.post<DismissSignalResult>(`/signals/${enc(signalId)}/dismiss`, note ? { note } : {});
export const previewDoctorCleanup = (checkId = 'runtime.disk') => api.post<CleanupPreview>('/cleanups/preview', { checkId });
export const confirmDoctorCleanup = (previewId: string, targetIds: string[]) => api.post<CleanupJob>(`/cleanups/${enc(previewId)}/confirm`, { targetIds });
export const getDoctorCleanupJob = (jobId: string) => api.get<CleanupJob>(`/cleanups/jobs/${enc(jobId)}`);
export const createDoctorCheckup = () => api.post<Checkup>('/checkups', { trigger: 'manual' });
export const getDoctorCheckup = (checkupId: string) => api.get<Checkup>(`/checkups/${enc(checkupId)}`);
