export type MessagesSettings = {
  baseUrl?: string;
  urlEnv?: string;
  tokenEnv?: string;
};

const KNOWN = new Set(['baseUrl', 'urlEnv', 'tokenEnv']);

export function settingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['messages settings must be an object'];
  const obj = raw as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!KNOWN.has(key)) problems.push(`unknown messages setting "${key}"`);
  }
  if (obj.baseUrl !== undefined) {
    if (typeof obj.baseUrl !== 'string' || !/^https?:\/\//.test(obj.baseUrl)) {
      problems.push('messages.baseUrl must be an http(s) URL');
    }
  }
  for (const key of ['urlEnv', 'tokenEnv'] as const) {
    if (obj[key] !== undefined && (typeof obj[key] !== 'string' || !obj[key].trim())) {
      problems.push(`messages.${key} must be a non-empty env var name`);
    }
  }
  return problems;
}
