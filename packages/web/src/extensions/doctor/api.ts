import type { ConfigSnapshot, SecretWrite } from '@quack/sdk/config-schema';
import { apiFetch, json } from '../../api.ts';

export type IncidentStatus = 'open' | 'acknowledged' | 'resolved';
export type IncidentAudience = 'operator' | 'internal';

export type DoctorIncident = {
  fingerprint: string;
  title: string;
  tool: string;
  category: string;
  audience: IncidentAudience;
  severity: 'critical' | 'warn' | 'info';
  status: IncidentStatus;
  sampleExcerpt: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  sessionCount: number;
  silentSuccessCount: number;
  fixSessionKey?: string | null;
};

export type DoctorOccurrence = {
  sessionKey: string;
  tool: string;
  outcome: string;
  excerpt: string;
  seenAt?: number;
};

export type DoctorProbeResult = {
  name: string;
  status: 'ok' | 'warn' | 'error' | 'na';
  detail: string;
  latencyMs?: number;
};

export type DoctorSummary = {
  scannedSessions: number;
  silentSuccessSessions: number;
  openTotal: number;
  openCritical: number;
  openWarn: number;
  openOperator: number;
  openInternal: number;
};

export type DoctorReportData = {
  status: 'healthy' | 'degraded' | 'unhealthy';
  summary: string;
  windowHours: number;
  generatedAt: string;
  probes: DoctorProbeResult[];
  findings: Array<{
    fingerprint: string;
    severity: 'critical' | 'warn' | 'info';
    category: string;
    title: string;
    diagnosis: string;
    impact: { occurrences: number; sessions: number; silentSuccesses: number; firstSeen: string; lastSeen: string };
    evidence: Array<{ sessionKey: string; tool?: string; excerpt: string; at?: string }>;
    remediation: { summary: string; command?: string; url?: string };
  }>;
};

export const parseDoctorReport = (content?: string): DoctorReportData | undefined => {
  if (!content) return undefined;
  try {
    const parsed = JSON.parse(content) as DoctorReportData;
    return parsed && typeof parsed === 'object' && typeof parsed.status === 'string' && Array.isArray(parsed.findings) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export const getDoctorSummary = async (windowHours?: number): Promise<DoctorSummary> =>
  json(await apiFetch(`apps/doctor/summary${windowHours ? `?windowHours=${windowHours}` : ''}`));

export const listDoctorIncidents = async (status?: IncidentStatus, audience?: IncidentAudience): Promise<{ incidents: DoctorIncident[] }> => {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (audience) params.set('audience', audience);
  const qs = params.toString();
  return json(await apiFetch(`apps/doctor/incidents${qs ? `?${qs}` : ''}`));
};

export const getDoctorIncident = async (fp: string): Promise<{ incident: DoctorIncident; occurrences: DoctorOccurrence[] }> =>
  json(await apiFetch(`apps/doctor/incidents/${encodeURIComponent(fp)}`));

export const ackDoctorIncident = async (fp: string, status: IncidentStatus, note?: string): Promise<{ incident: DoctorIncident }> =>
  json(await apiFetch(`apps/doctor/incidents/${encodeURIComponent(fp)}/ack`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status, ...(note ? { note } : {}) }),
  }));

export const fixDoctorIncidentPr = async (fp: string): Promise<{ session: string; title: string }> =>
  json(await apiFetch(`apps/doctor/incidents/${encodeURIComponent(fp)}/fix-pr`, { method: 'POST' }));

export const runDoctorProbes = async (): Promise<{ probes: DoctorProbeResult[] }> =>
  json(await apiFetch('apps/doctor/probe', { method: 'POST' }));

export const runDoctorScan = async (limit = 50): Promise<{ scanned: number; errors: number }> =>
  json(await apiFetch(`apps/doctor/scan?limit=${limit}`, { method: 'POST' }));

export const investigateDoctor = async (fingerprint?: string): Promise<{ session: string; title: string }> =>
  json(await apiFetch('apps/doctor/investigate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(fingerprint ? { fingerprint } : {}),
  }));

export const getDoctorConfig = async (): Promise<ConfigSnapshot> => json(await apiFetch('config'));

export const patchDoctorExtensionConfig = async (
  name: string,
  patch: { values?: Record<string, unknown>; secrets?: Record<string, SecretWrite> },
): Promise<unknown> =>
  json(await apiFetch(`config/extensions/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }));

export const patchDoctorSecret = async (scope: string, key: string, secret: SecretWrite): Promise<unknown> => {
  const path = `config/secrets/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`;
  const init: RequestInit = secret === null
    ? { method: 'DELETE' }
    : { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(secret) };
  return json(await apiFetch(path, init));
};
