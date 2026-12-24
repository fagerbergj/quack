import type { LoopEvent } from '@quack/sdk';
import { isPlainObject, type Action, type EvidenceItem, type SignalRecordInput, type SignalSeverity } from './types.ts';

const strField = (obj: Record<string, unknown>, key: string): string | undefined =>
  typeof obj[key] === 'string' && obj[key].trim() ? obj[key].trim() : undefined;

const numField = (obj: Record<string, unknown>, key: string): number | undefined =>
  typeof obj[key] === 'number' && Number.isInteger(obj[key]) ? obj[key] : undefined;

function parseEvidence(raw: unknown): EvidenceItem[] {
  if (!Array.isArray(raw)) return [];
  const out: EvidenceItem[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const label = strField(item, 'label');
    const value = strField(item, 'value');
    if (label && value) out.push({ label: label.slice(0, 80), value: value.slice(0, 160) });
  }
  return out.slice(0, 6);
}

function defaultActionForKind(kind: string, subjectId?: string): Action[] {
  if (kind.startsWith('provider.')) {
    const path = subjectId ? `#/settings/models/${subjectId}` : '#/settings/models';
    return [{ type: 'open_settings', label: 'Open model settings', settingsPath: path }];
  }
  if (kind.startsWith('webhook.')) {
    return [{ type: 'open_settings', label: 'Fix in settings', settingsPath: '#/settings/extensions/github?field=webhookSecret' }];
  }
  if (kind.startsWith('extension.')) {
    const path = subjectId ? `#/settings/extensions/${subjectId}` : '#/settings/extensions';
    return [{ type: 'open_settings', label: 'Inspect extension', settingsPath: path }];
  }
  if (kind.startsWith('container.')) {
    return [{ type: 'open_settings', label: 'Open system settings', settingsPath: '#/settings/system' }];
  }
  return [{ type: 'open_fix_pr', label: 'View proposed fix' }];
}

const ALLOWED_ACTION_TYPES = new Set<Action['type']>(['open_settings', 'retest', 'cleanup', 'open_fix_pr', 'dismiss']);
const SETTINGS_PATH_RE = /^#\/settings\/[a-z0-9][a-z0-9-/]*(\?field=[A-Za-z0-9_.-]+)?$/;

function sanitizeAction(raw: Record<string, unknown>): Action | undefined {
  const type = strField(raw, 'type') as Action['type'] | undefined;
  const label = strField(raw, 'label');
  if (!type || !ALLOWED_ACTION_TYPES.has(type) || !label) return undefined;
  if (type === 'open_settings') {
    const settingsPath = strField(raw, 'settingsPath');
    return settingsPath && SETTINGS_PATH_RE.test(settingsPath) ? { type, label: label.slice(0, 80), settingsPath } : undefined;
  }
  const checkId = strField(raw, 'checkId');
  const signalId = strField(raw, 'signalId');
  if ((type === 'retest' || type === 'cleanup') && !checkId) return undefined;
  return { type, label: label.slice(0, 80), ...(checkId && { checkId }), ...(signalId && { signalId }) };
}

function parseExplicitSignal(data: Record<string, unknown>, fallbackKind: string): SignalRecordInput | undefined {
  const kind = strField(data, 'kind') ?? fallbackKind;
  const title = strField(data, 'title');
  if (!title) return undefined;
  const source = strField(data, 'source') ?? kind.split('.')[0] ?? 'runtime';
  const subjectId = strField(data, 'subjectId');
  const subjectType = strField(data, 'subjectType');
  const httpStatus = numField(data, 'httpStatus');
  const severity: SignalSeverity = data.severity === 'critical' ? 'critical' : 'warning';
  const fingerprint = strField(data, 'fingerprint') ?? `${kind}:${source}:${subjectId ?? 'global'}`;
  const whyItMatters = strField(data, 'whyItMatters') ?? 'This runtime reliability signal indicates an issue that may disrupt sessions.';
  const evidence = parseEvidence(data.evidence);
  const rawActions = Array.isArray(data.actions)
    ? data.actions.filter(isPlainObject).map(sanitizeAction).filter((a): a is Action => Boolean(a))
    : [];
  const actions = rawActions.length > 0 ? rawActions : defaultActionForKind(kind, subjectId);
  return {
    fingerprint,
    kind,
    title: title.slice(0, 160),
    whyItMatters: whyItMatters.slice(0, 240),
    severity,
    source,
    ...(subjectId && { subjectId }),
    ...(subjectType && { subjectType }),
    ...(httpStatus !== undefined && { httpStatus }),
    ...(evidence.length > 0 && { evidence }),
    actions,
  };
}

function parseProviderEvent(kind: string, data: Record<string, unknown>): SignalRecordInput {
  const provider = strField(data, 'provider') ?? strField(data, 'subjectId') ?? 'unknown';
  const httpStatus = numField(data, 'httpStatus') ?? (kind === 'provider.http_401' ? 401 : kind === 'provider.http_429' ? 429 : 500);
  const severity: SignalSeverity = httpStatus === 401 || httpStatus === 402 || httpStatus >= 500 ? 'critical' : 'warning';
  const title = httpStatus === 401
    ? `Model provider "${provider}" rejected credentials`
    : httpStatus === 429
      ? `Model provider "${provider}" is rate limiting requests`
      : `Model provider "${provider}" returned HTTP ${httpStatus}`;
  return {
    fingerprint: `${kind}:${provider}`,
    kind,
    title,
    whyItMatters: 'Sessions using this provider will fail or stall until the provider issue is resolved.',
    severity,
    source: 'provider',
    subjectId: 'models.providers',
    subjectType: 'check',
    httpStatus,
    evidence: [{ label: 'Provider', value: provider }, { label: 'Status', value: `HTTP ${httpStatus}` }],
    actions: [{ type: 'open_settings', label: 'Open model settings', settingsPath: `#/settings/models/${provider}` }],
  };
}

function parseWebhookEvent(kind: string, data: Record<string, unknown>): SignalRecordInput {
  const target = strField(data, 'extension') ?? strField(data, 'source') ?? 'github';
  const httpStatus = numField(data, 'httpStatus') ?? 500;
  return {
    fingerprint: `${kind}:${target}:${httpStatus}`,
    kind,
    title: `${target} webhook deliveries are failing`,
    whyItMatters: 'Incoming events from this integration may be missed until webhook handling succeeds.',
    severity: httpStatus >= 500 || httpStatus === 401 ? 'critical' : 'warning',
    source: 'webhook',
    subjectId: `integrations.${target}`,
    subjectType: 'check',
    httpStatus,
    evidence: [{ label: 'Integration', value: target }, { label: 'Status', value: `HTTP ${httpStatus}` }],
    actions: [{ type: 'open_settings', label: 'Fix in settings', settingsPath: `#/settings/extensions/${target}` }],
  };
}

function parseExtensionLoadEvent(kind: string, data: Record<string, unknown>): SignalRecordInput {
  const ext = strField(data, 'extension') ?? strField(data, 'name') ?? 'unknown';
  const detail = strField(data, 'detail') ?? 'Extension failed to load';
  return {
    fingerprint: `${kind}:${ext}`,
    kind,
    title: `Extension "${ext}" failed to load`,
    whyItMatters: 'Tools and pages provided by this extension are unavailable until it loads cleanly.',
    severity: 'critical',
    source: 'extension',
    subjectId: 'runtime.extensions',
    subjectType: 'check',
    evidence: [{ label: 'Extension', value: ext }, { label: 'Reason', value: detail.slice(0, 120) }],
    actions: [{ type: 'open_settings', label: `Inspect ${ext}`, settingsPath: `#/settings/extensions/${ext}` }],
  };
}

function parseContainerSpawnEvent(kind: string, data: Record<string, unknown>): SignalRecordInput {
  const detail = strField(data, 'detail') ?? 'Container launch failed';
  return {
    fingerprint: `${kind}:docker`,
    kind,
    title: 'Session container failed to start',
    whyItMatters: 'Isolated sessions cannot run until Docker container creation succeeds again.',
    severity: 'critical',
    source: 'container',
    subjectId: 'runtime.docker',
    subjectType: 'check',
    evidence: [{ label: 'Driver', value: 'docker' }, { label: 'Reason', value: detail.slice(0, 120) }],
    actions: [{ type: 'open_settings', label: 'Open system settings', settingsPath: '#/settings/system' }],
  };
}

/** Converts a verified structured Quack subsystem event into a Doctor v2 runtime signal (never scrapes bash stdout). */
export function extractStructuredSignal(event: LoopEvent): SignalRecordInput | undefined {
  if (!isPlainObject(event.data)) return undefined;
  const data = event.data;
  if (event.type === 'doctor.signal') return parseExplicitSignal(data, 'runtime.signal');
  if (event.type.startsWith('provider.')) return parseProviderEvent(event.type, data);
  if (event.type.startsWith('webhook.')) return parseWebhookEvent(event.type, data);
  if (event.type.startsWith('extension.')) return parseExtensionLoadEvent(event.type, data);
  if (event.type.startsWith('container.')) return parseContainerSpawnEvent(event.type, data);
  if (event.type.startsWith('runtime.')) return parseExplicitSignal(data, event.type);
  return undefined;
}
