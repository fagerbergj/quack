export type DiagnosticCategory =
  | 'auth'
  | 'quota'
  | 'connection'
  | 'sandbox_env'
  | 'tool_error'
  | 'model_fault'
  | 'judge_outage'
  | 'loop_guard';

export type DiagnosticSeverity = 'critical' | 'warn' | 'info';
export type IncidentAudience = 'operator' | 'internal';
export type IncidentStatus = 'open' | 'acknowledged' | 'resolved';
export type ProbeStatus = 'ok' | 'warn' | 'error' | 'na';

export type DiagnosticEvent = {
  fingerprint: string;
  category: DiagnosticCategory;
  severity: DiagnosticSeverity;
  tool: string;
  title: string;
  excerpt: string;
  seenAt: number;
};

export type SessionScanInput = {
  sessionKey: string;
  contentHash: string;
  outcome: string;
  silentSuccess: boolean;
  scannedAt: number;
  events: DiagnosticEvent[];
};

export type DoctorIncident = {
  fingerprint: string;
  category: DiagnosticCategory;
  audience: IncidentAudience;
  severity: DiagnosticSeverity;
  tool: string;
  title: string;
  sampleExcerpt: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  sessionCount: number;
  silentSuccessCount: number;
  status: IncidentStatus;
  ackNote: string | null;
  ackedAt: number | null;
  fixSessionKey: string | null;
};

export type DoctorOccurrence = {
  fingerprint: string;
  sessionKey: string;
  tool: string;
  excerpt: string;
  outcome: string;
  seenAt: number;
};

export type DoctorProbeResult = {
  name: string;
  status: ProbeStatus;
  latencyMs?: number;
  detail: string;
};

export type DoctorReport = {
  generatedAt: string;
  windowHours: number;
  status: 'healthy' | 'degraded' | 'unhealthy';
  summary: string;
  probes: DoctorProbeResult[];
  findings: Array<{
    fingerprint: string;
    severity: DiagnosticSeverity;
    category: DiagnosticCategory;
    title: string;
    diagnosis: string;
    impact: {
      occurrences: number;
      sessions: number;
      silentSuccesses: number;
      firstSeen: string;
      lastSeen: string;
    };
    evidence: Array<{
      sessionKey: string;
      tool?: string;
      excerpt: string;
      at?: string;
    }>;
    remediation: {
      summary: string;
      command?: string;
      url?: string;
    };
  }>;
};

export type DoctorSettings = {
  maxConcurrency?: number;
  windowHours?: number;
};
