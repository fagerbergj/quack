// Configuration and onboarding commands for the quack CLI.
import { PROVIDER_APIS, validateSecretWrite, type ConfigSnapshot, type SecretRef, type SecretWrite } from '@quack/sdk';
import { ApiError, type Client } from './api.ts';

export type CliOut = { stdout: (s: string) => void; stderr: (s: string) => void; stdin?: () => Promise<string> };
export type CliResult = { data: unknown; text: string; streamed?: boolean; next?: string };
export type ConfigOpts = {
  url?: string;
  name?: string;
  api?: string;
  env?: string;
  file?: string;
  stdin?: boolean;
  'api-key-env'?: string;
  'api-key-file'?: string;
  'api-key-stdin'?: boolean;
  id?: string;
  model?: string;
  permissions?: string;
};

export const CONFIG_USAGE = 'config [list | set <scope>.<key> <value> | secret set|rm <scope>.<key> | provider list|add|test|rm | export | rotate-key]';
export const ONBOARD_USAGE = 'onboard --url <url> [--id local] [--model M] [--permissions auto|ask] [--api-key-env VAR | --api-key-file PATH | --api-key-stdin]';

const SECRET_USAGE = 'config secret set <scope>.<key> (--env <VAR> | --file <PATH> | --stdin) | rm <scope>.<key>';
const PROVIDER_USAGE = 'config provider list | add <id> --url <url> [--name N] [--api P1,P2] [--api-key-env VAR | --api-key-file PATH | --api-key-stdin] | test <id> | rm <id>';

const usageError = (m: string) => new ApiError(m, -1);

export function table(rows: Array<Array<string | number | undefined>>, head: string[]): string {
  const all = [head, ...rows.map((r) => r.map((v) => String(v ?? '')))];
  const widths = head.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  return all.map((r) => r.map((v, i) => v.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

export function httpUrl(url: string): string {
  if (!URL.canParse(url)) throw usageError(`${url} is not an http or https URL`);
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol)) throw usageError(`${url} is not an http or https URL`);
  if (parsed.username || parsed.password) {
    throw usageError('URL must not contain embedded credentials; use --api-key-env, --api-key-file, or --api-key-stdin');
  }
  return url.replace(/\/+$/, '');
}

function parseScopeKey(arg: string | undefined, usage: string): [string, string] {
  if (!arg) throw usageError(`usage: quack ${usage}`);
  const dot = arg.indexOf('.');
  if (dot <= 0 || dot >= arg.length - 1) throw usageError(`expected <scope>.<key>; usage: quack ${usage}`);
  return [arg.slice(0, dot), arg.slice(dot + 1)];
}

function parseConfigValue(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function secretRefDetail(ref: SecretRef): string {
  if (ref.source === 'stored') return ref.hint;
  return `${ref.key} (${ref.resolved ? 'resolved' : 'missing'})`;
}

function secretRefSummary(ref: SecretRef): string {
  if (ref.source === 'stored') return `stored (${ref.hint})`;
  return `${ref.source}:${ref.key} (${ref.resolved ? 'resolved' : 'missing'})`;
}

const MAX_STDIN_SECRET_BYTES = 65_536;

type SecretInputStream = NodeJS.ReadableStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  pause?: () => unknown;
  resume?: () => unknown;
};

type TtyReadState = { chars: string[]; bytes: number; done: boolean; error?: Error };

function applyTtyChunk(state: TtyReadState, str: string, maxBytes: number): void {
  for (const ch of str) {
    if (ch === '\u0003') {
      state.error = usageError('aborted');
      return;
    }
    if (ch === '\r' || ch === '\n' || ch === '\u0004') {
      state.done = true;
      return;
    }
    if (ch === '\u007f' || ch === '\b') {
      const removed = state.chars.pop();
      if (removed !== undefined) state.bytes -= Buffer.byteLength(removed, 'utf8');
      continue;
    }
    state.bytes += Buffer.byteLength(ch, 'utf8');
    if (state.bytes > maxBytes) {
      state.error = usageError('secret input exceeds 64 KiB limit');
      return;
    }
    state.chars.push(ch);
  }
}

async function readTtySecret(input: SecretInputStream, stderr: (s: string) => void, maxBytes: number): Promise<string> {
  stderr('Enter secret: ');
  const wasRaw = Boolean(input.isRaw);
  input.setRawMode?.(true);
  input.resume?.();
  try {
    return await new Promise<string>((resolve, reject) => {
      const state: TtyReadState = { chars: [], bytes: 0, done: false };
      const cleanup = () => {
        input.removeListener('data', onData);
        input.removeListener('end', onEnd);
        input.removeListener('error', onErr);
      };
      const onData = (chunk: Buffer | string) => {
        applyTtyChunk(state, typeof chunk === 'string' ? chunk : chunk.toString('utf8'), maxBytes);
        if (state.error) { cleanup(); reject(state.error); }
        else if (state.done) { cleanup(); resolve(state.chars.join('')); }
      };
      const onEnd = () => { cleanup(); resolve(state.chars.join('')); };
      const onErr = (err: Error) => { cleanup(); reject(err); };
      input.on('data', onData);
      input.on('end', onEnd);
      input.on('error', onErr);
    });
  } finally {
    input.setRawMode?.(wasRaw);
    input.pause?.();
    stderr('\n');
  }
}

async function readBoundedStream(input: SecretInputStream, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of input) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
      total += buf.length;
      if (total > maxBytes) throw usageError('secret input exceeds 64 KiB limit');
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    input.pause?.();
  }
}

export async function readProcessStdin(
  input: SecretInputStream = process.stdin,
  stderr: (s: string) => void = (s) => process.stderr.write(s),
  maxBytes = MAX_STDIN_SECRET_BYTES,
): Promise<string> {
  if (input.isTTY && typeof input.setRawMode === 'function') {
    return readTtySecret(input, stderr, maxBytes);
  }
  return readBoundedStream(input, maxBytes);
}

async function buildSecretWrite(
  flags: { env?: string; file?: string; stdin?: boolean },
  labels: [string, string, string],
  required: boolean,
  out: CliOut,
): Promise<Exclude<SecretWrite, null> | undefined> {
  const count = [flags.env !== undefined, flags.file !== undefined, Boolean(flags.stdin)].filter(Boolean).length;
  if (count > 1) throw usageError(`specify only one of ${labels.join(', ')}`);
  if (count === 0) {
    if (required) throw usageError(`specify one of ${labels.join(', ')}`);
    return undefined;
  }
  let write: Exclude<SecretWrite, null>;
  if (flags.env !== undefined) {
    write = { source: 'env', key: flags.env };
  } else if (flags.file !== undefined) {
    write = { source: 'file', key: flags.file };
  } else {
    const raw = await (out.stdin ? out.stdin() : readProcessStdin(process.stdin, out.stderr));
    write = { source: 'stored', value: raw.trim() };
  }
  const err = validateSecretWrite(write);
  if (err) throw usageError(err);
  return write;
}

function providerApiKey(o: ConfigOpts, out: CliOut) {
  return buildSecretWrite(
    { env: o['api-key-env'], file: o['api-key-file'], stdin: o['api-key-stdin'] },
    ['--api-key-env', '--api-key-file', '--api-key-stdin'],
    false,
    out,
  );
}

function formatProviders(s: ConfigSnapshot): string {
  if (!s.providers.length) return 'none';
  return table(
    s.providers.map((p) => [p.id, p.name, p.baseUrl, p.apiKey ? secretRefSummary(p.apiKey) : '-']),
    ['ID', 'NAME', 'URL', 'API KEY'],
  );
}

function formatConfigSnapshot(s: ConfigSnapshot): string {
  const general = table(
    [
      ['defaultModel', s.general.defaultModel ?? '(none)'],
      ['fallbackModel', s.general.fallbackModel ?? '(none)'],
      ['defaultPermissions', s.general.defaultPermissions],
    ],
    ['SETTING', 'VALUE'],
  );
  const extensions = s.extensions.length
    ? table(
        s.extensions.map((e) => [
          e.name,
          e.loaded ? 'loaded' : 'unloaded',
          e.missingRequired.length ? `needs setup (${e.missingRequired.join(', ')})` : 'ok',
        ]),
        ['NAME', 'STATE', 'SETUP'],
      )
    : 'none';
  const secrets = s.secrets.length
    ? table(
        s.secrets.map((entry) => [`${entry.scope}.${entry.key}`, entry.ref.source, secretRefDetail(entry.ref)]),
        ['KEY', 'SOURCE', 'DETAIL'],
      )
    : 'none';
  return ['General', general, '', 'Providers', formatProviders(s), '', 'Extensions', extensions, '', 'Secrets', secrets].join('\n');
}

async function configSet(c: Client, [target, ...rest]: string[]): Promise<CliResult> {
  const [scope, key] = parseScopeKey(target, 'config set <scope>.<key> <value>');
  if (!rest.length) throw usageError('usage: quack config set <scope>.<key> <value>');
  const raw = rest.join(' ');
  if (scope === 'general') {
    if (key === 'defaultPermissions') {
      if (raw !== 'auto' && raw !== 'ask') throw usageError('general.defaultPermissions must be auto or ask');
      const data = await c.updateGeneralConfig({ defaultPermissions: raw });
      return { data, text: `set general.defaultPermissions = ${raw}` };
    }
    if (key === 'defaultModel' || key === 'fallbackModel') {
      const data = await c.updateGeneralConfig({ [key]: raw });
      return { data, text: `set general.${key} = ${raw}` };
    }
    throw usageError('general supports defaultModel, fallbackModel, or defaultPermissions');
  }
  const value = parseConfigValue(raw);
  const data = await c.updateExtensionConfig(scope, { values: { [key]: value } });
  return { data, text: `set ${scope}.${key} = ${typeof value === 'string' ? value : JSON.stringify(value)}` };
}

async function configSecret(c: Client, [sub, target]: string[], o: ConfigOpts, out: CliOut): Promise<CliResult> {
  if (sub === 'set') {
    const [scope, key] = parseScopeKey(target, SECRET_USAGE);
    const write = await buildSecretWrite({ env: o.env, file: o.file, stdin: o.stdin }, ['--env', '--file', '--stdin'], true, out);
    const data = await c.setSecret(scope, key, write!);
    return { data, text: `set ${scope}.${key}: ${secretRefSummary(data.ref)}` };
  }
  if (sub === 'rm') {
    const [scope, key] = parseScopeKey(target, 'config secret rm <scope>.<key>');
    const data = await c.deleteSecret(scope, key);
    return { data, text: `removed ${scope}.${key}` };
  }
  throw usageError(`usage: quack ${SECRET_USAGE}`);
}

async function providerAdd(c: Client, [id]: string[], o: ConfigOpts, out: CliOut): Promise<CliResult> {
  if (!id || !o.url) throw usageError(`usage: quack ${PROVIDER_USAGE}`);
  const baseUrl = httpUrl(o.url);
  const apiKey = await providerApiKey(o, out);
  const apis = o.api ? o.api.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  if (apis?.some((a) => !(PROVIDER_APIS as readonly string[]).includes(a))) {
    throw usageError(`--api entries must be one of ${PROVIDER_APIS.join(', ')}`);
  }
  const data = await c.saveProvider(id, { ...(o.name && { name: o.name }), baseUrl, ...(apis?.length && { apis }), ...(apiKey && { apiKey }) });
  const keyNote = data.provider.apiKey ? ` (${secretRefSummary(data.provider.apiKey)})` : '';
  return { data, text: `saved provider ${id}: ${data.provider.baseUrl}${keyNote}` };
}

async function providerTest(c: Client, [id]: string[]): Promise<CliResult> {
  if (!id) throw usageError('usage: quack config provider test <id>');
  const snap = await c.config();
  const provider = snap.providers.find((p) => p.id === id);
  if (!provider) throw new ApiError(`no such provider: ${id}`, 404);
  const data = await c.testProvider({ id: provider.id, baseUrl: provider.baseUrl, ...(provider.api && { api: provider.api }) });
  if (!data.ok) throw new ApiError(`provider ${id} test failed: ${data.detail}`, -1);
  const models = data.models.length ? `\nmodels: ${data.models.map((m) => m.id).join(', ')}` : '';
  return { data, text: `${id}: ok (${data.latencyMs}ms) ${data.detail}${models}` };
}

async function configProvider(c: Client, [sub = 'list', ...rest]: string[], o: ConfigOpts, out: CliOut): Promise<CliResult> {
  if (sub === 'list') {
    const snap = await c.config();
    return { data: { providers: snap.providers }, text: formatProviders(snap) };
  }
  if (sub === 'add') return providerAdd(c, rest, o, out);
  if (sub === 'test') return providerTest(c, rest);
  if (sub === 'rm') {
    const [id] = rest;
    if (!id) throw usageError('usage: quack config provider rm <id>');
    const data = await c.deleteProvider(id);
    return { data, text: `removed provider ${id}` };
  }
  throw usageError(`usage: quack ${PROVIDER_USAGE}`);
}

export async function configCmd(c: Client, [sub = 'list', ...rest]: string[], o: ConfigOpts, out: CliOut): Promise<CliResult> {
  if (sub === 'list') {
    const data = await c.config();
    return { data, text: formatConfigSnapshot(data) };
  }
  if (sub === 'set') return configSet(c, rest);
  if (sub === 'secret') return configSecret(c, rest, o, out);
  if (sub === 'provider') return configProvider(c, rest, o, out);
  if (sub === 'export') {
    const data = await c.exportConfig();
    return { data, text: JSON.stringify(data, null, 2) };
  }
  if (sub === 'rotate-key') {
    const data = await c.rotateMasterKey();
    const loc = data.masterKey.path ? `: ${data.masterKey.path}` : '';
    return { data, text: `rotated master key to version ${data.masterKey.keyVersion} (${data.masterKey.source}${loc})` };
  }
  throw usageError(`usage: quack ${CONFIG_USAGE}`);
}

function chooseDefaultModel(id: string, requested: string | undefined, discovered: Array<{ id: string }>): string | undefined {
  if (requested) return requested.includes('/') ? requested : `${id}/${requested}`;
  const first = discovered[0]?.id;
  if (!first) return undefined;
  return first.startsWith(`${id}/`) ? first : `${id}/${first}`;
}

export async function onboardCmd(c: Client, o: ConfigOpts, out: CliOut): Promise<CliResult> {
  if (!o.url) throw usageError(`usage: quack ${ONBOARD_USAGE}`);
  const baseUrl = httpUrl(o.url);
  const id = o.id || 'local';
  const permissions = o.permissions ?? 'auto';
  if (permissions !== 'auto' && permissions !== 'ask') throw usageError('--permissions must be auto or ask');
  const apiKey = await providerApiKey(o, out);
  const test = await c.testProvider({ baseUrl, ...(apiKey && { apiKey }) });
  if (!test.ok) throw new ApiError(`provider unreachable (${baseUrl}): ${test.detail}`, -1);
  const { provider } = await c.saveProvider(id, { ...(o.name && { name: o.name }), baseUrl, ...(apiKey && { apiKey }) });
  const defaultModel = chooseDefaultModel(id, o.model, test.models);
  const { general } = await c.updateGeneralConfig({ ...(defaultModel && { defaultModel }), defaultPermissions: permissions });
  const done = await c.completeOnboarding();
  const lines = [
    `provider ${id} (${provider.baseUrl}): ok (${test.latencyMs}ms, ${test.models.length} models)`,
    `defaultModel: ${general.defaultModel ?? '(none)'}`,
    `defaultPermissions: ${general.defaultPermissions}`,
    'onboarding complete',
  ];
  return { data: { provider, test, general, onboardingNeeded: done.onboardingNeeded }, text: lines.join('\n') };
}
