export type CheckGroup = 'config' | 'integrations' | 'models' | 'runtime';
export type CheckStatus = 'passing' | 'warning' | 'failing' | 'skipped';
export type OverallStatus = 'healthy' | 'degraded' | 'unhealthy';
export type SignalSeverity = 'critical' | 'warning';
export type SignalState = 'active' | 'dismissed' | 'resolved';
export type DiagnosisOutcome = 'still_failing' | 'cleared' | 'inconclusive';
export type ActionType = 'open_settings' | 'retest' | 'cleanup' | 'open_fix_pr' | 'dismiss';
export type RunTrigger = 'manual' | 'scheduled';
export type AsyncStatus = 'queued' | 'running' | 'completed' | 'failed';
export type CleanupTargetKind = 'eval-sessions' | 'session-workdir' | 'other';

export type EvidenceItem = {
  label: string;
  value: string;
};

export type Action = {
  type: ActionType;
  label: string;
  settingsPath?: string;
  checkId?: string;
  signalId?: string;
};

export type Diagnosis = {
  outcome: DiagnosisOutcome;
  checkupId?: string;
  summary: string;
  recommendation: string;
  investigatedAt: string;
};

export type CheckCleanupSummary = {
  reclaimableBytes: number;
  targetCount: number;
};

export type CheckItem = {
  id: string;
  name: string;
  group: CheckGroup;
  status: CheckStatus;
  title: string;
  whyItMatters?: string;
  passingDetail?: string;
  checkedAt: string;
  durationMs?: number;
  evidence?: EvidenceItem[];
  actions: Action[];
  diagnosis?: Diagnosis;
  cleanup?: CheckCleanupSummary;
};

export type Counts = {
  checksTotal: number;
  passing: number;
  warning: number;
  failing: number;
  skipped: number;
  activeSignals: number;
  criticalSignals: number;
  warningSignals: number;
};

export type Signal = {
  id: string;
  fingerprint: string;
  kind: string;
  title: string;
  whyItMatters: string;
  severity: SignalSeverity;
  state: SignalState;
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
};

export type ActiveRun = {
  id: string;
  status: 'queued' | 'running';
  trigger: RunTrigger;
  startedAt: string;
};

export type ActiveCheckup = {
  id: string;
  status: 'queued' | 'running';
  trigger: RunTrigger;
  startedAt: string;
  sessionKey?: string;
};

export type ActiveCleanup = {
  id: string;
  previewId: string;
  checkId: string;
  status: 'queued' | 'running';
  totalTargets: number;
  completedTargets: number;
  totalBytes: number;
  reclaimedBytes: number;
  startedAt: string;
};

export type HealthSnapshot = {
  snapshotId: string;
  runId?: string;
  checkedAt: string;
  overallStatus: OverallStatus;
  counts: Counts;
  checks: CheckItem[];
  activeSignals: Signal[];
  activeRun?: ActiveRun;
  activeCheckup?: ActiveCheckup;
  activeCleanup?: ActiveCleanup;
};

export type Run = {
  id: string;
  status: AsyncStatus;
  trigger: RunTrigger;
  startedAt: string;
  completedAt?: string;
  snapshotId?: string;
  error?: string;
};

export type RetestResult = {
  check: CheckItem;
  overallStatus: OverallStatus;
  counts: Counts;
  checkedAt: string;
  snapshotId?: string;
};

export type SignalList = {
  items: Signal[];
  nextCursor: string | null;
};

export type DismissSignalResult = {
  signal: Signal;
  overallStatus: OverallStatus;
  counts: Counts;
  checkedAt?: string;
  snapshotId?: string;
};

export type CleanupTarget = {
  id: string;
  path: string;
  kind: CleanupTargetKind;
  bytes: number;
  reason: string;
  lastUsedAt?: string;
};

export type CleanupPreview = {
  id: string;
  checkId: string;
  expiresAt: string;
  targets: CleanupTarget[];
  totalBytes: number;
};

export type CleanupFailure = {
  id: string;
  reason: string;
};

export type CleanupJob = {
  id: string;
  previewId: string;
  checkId: string;
  status: AsyncStatus;
  totalTargets: number;
  completedTargets: number;
  totalBytes: number;
  reclaimedBytes: number;
  deleted: CleanupTarget[];
  failed?: CleanupFailure[];
  startedAt: string;
  completedAt?: string;
  check?: CheckItem;
  overallStatus?: OverallStatus;
  counts?: Counts;
  checkedAt?: string;
  snapshotId?: string;
  error?: string;
};

export type CheckupScope = {
  checkIds?: string[];
  signalIds?: string[];
};

export type CheckupResult = {
  subjectType: 'check' | 'signal';
  checkId?: string;
  signalId?: string;
  diagnosis: Diagnosis;
  investigatedAt: string;
};

export type Checkup = {
  id: string;
  status: AsyncStatus;
  trigger: RunTrigger;
  scope: CheckupScope;
  startedAt: string;
  completedAt?: string;
  sessionKey?: string;
  summary?: string;
  results?: CheckupResult[];
  error?: string;
};

export type DoctorSettings = {
  diskWarnGb?: number;
  diskFailGb?: number;
  staleWorkdirDays?: number;
  signalExpireDays?: number;
};

export type DoctorReport = {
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
};

export type SignalRecordInput = {
  fingerprint: string;
  kind: string;
  title: string;
  whyItMatters: string;
  severity: SignalSeverity;
  source: string;
  subjectId?: string;
  subjectType?: string;
  httpStatus?: number;
  evidence?: EvidenceItem[];
  actions: Action[];
};

/** Single canonical status and count derivation shared by GET /status, retest, cleanup, and dismiss. */
export function deriveHealth(checks: readonly CheckItem[], activeSignals: readonly Signal[]): { overallStatus: OverallStatus; counts: Counts } {
  let passing = 0;
  let warning = 0;
  let failing = 0;
  let skipped = 0;
  for (const c of checks) {
    if (c.status === 'passing') passing += 1;
    else if (c.status === 'warning') warning += 1;
    else if (c.status === 'failing') failing += 1;
    else skipped += 1;
  }
  let criticalSignals = 0;
  let warningSignals = 0;
  for (const s of activeSignals) {
    if (s.state !== 'active') continue;
    if (s.severity === 'critical') criticalSignals += 1;
    else warningSignals += 1;
  }
  const activeCount = criticalSignals + warningSignals;
  const overallStatus: OverallStatus = failing > 0 || criticalSignals > 0
    ? 'unhealthy'
    : warning > 0 || warningSignals > 0
      ? 'degraded'
      : 'healthy';
  return {
    overallStatus,
    counts: {
      checksTotal: checks.length,
      passing,
      warning,
      failing,
      skipped,
      activeSignals: activeCount,
      criticalSignals,
      warningSignals,
    },
  };
}

/** Formats byte counts cleanly for plain-English evidence and disk summaries. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v));
