#!/usr/bin/env node
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { escapeTerm } from '@quack/sdk/query';
import { formatGraphMermaid } from '@quack/sdk';
import { ApiError, client, whole, type ArtifactSummary, type AskSummary, type Client, type LedgerEntry, type Page, type SessionSummary, type VerdictCheck } from './api.ts';
import { CONFIG_USAGE, ONBOARD_USAGE, configCmd, httpUrl, onboardCmd, table, type CliOut, type CliResult, type ConfigOpts } from './config-cmd.ts';
import { configPath, DEFAULT_URL, readConfig, target, writeConfig, type Config, type Target } from './servers.ts';

type Out = CliOut;
type Env = Record<string, string | undefined>;
type Ctx = { env: Env; target: Target };
type Opts = ConfigOpts & {
  state?: string; agent?: string; key?: string; version?: string; json?: boolean; help?: boolean; print?: boolean; follow?: boolean; keys?: boolean; verdict?: boolean; cascade?: boolean; 'no-load'?: boolean;
  session?: string; server?: string; token?: string; text?: string; reason?: string; messages?: string; 'order-by'?: string; 'page-size'?: string; 'page-token'?: string;
};
// A command returns the API's JSON and how to print it for a person; `next` says how to read the next page, on stderr.
type Result = CliResult;
type Command = { usage: string; run: (c: Client, pos: string[], o: Opts, out: Out, ctx: Ctx) => Promise<Result> };

// The UI's groups as q: a session waiting on a person needs you whatever else it is doing.
const STATES: Record<string, string> = {
  running: 'state:running',
  needs_you: 'pendingAsks:>0',
  failed: 'lastRun.outcome:failed',
  done: '(state:idle OR state:stopped) AND pendingAsks:0',
};
const usageError = (m: string) => new ApiError(m, -1);
const ok = (data: unknown): Result => ({ data, text: 'ok' });
const and = (...terms: Array<string | false | undefined>) => terms.filter(Boolean).join(' AND ') || undefined;
const listed = (data: { nextPageToken?: string }, text: string): Result => ({ data, text, next: data.nextPageToken && `--page-token ${data.nextPageToken}` });

const page = (o: Opts, q?: string): Page => ({ q, orderBy: o['order-by'], pageSize: o['page-size'], pageToken: o['page-token'] });


// A read of a key the distributor does not know answers 404, so check first for a clear message.
async function known(c: Client, key: string): Promise<SessionSummary> {
  try {
    return await c.session(key);
  } catch (e) {
    throw e instanceof ApiError && e.status === 404 ? new ApiError(`no such session: ${key}`, 404) : e;
  }
}

// A q of the caller's own replaces the default of hiding archived sessions.
async function sessions(c: Client, pos: string[], o: Opts): Promise<Result> {
  if (o.state && !Object.hasOwn(STATES, o.state)) throw usageError(`--state must be one of ${Object.keys(STATES).join(', ')}`);
  const q = and(pos.length ? `(${pos.join(' ')})` : '-state:archived', o.state && STATES[o.state], o.agent && `agent:${escapeTerm(o.agent)}`);
  const data = await c.sessions(page(o, q));
  const list = data.sessions;
  if (o.keys) return listed(data, list.map((s) => s.key).join('\n'));
  return listed(data, table(list.map((s) => [s.key, s.agent, s.state, s.pendingAsks, s.title, s.lastActivity]), ['KEY', 'AGENT', 'STATE', 'ASKS', 'TITLE', 'LAST ACTIVITY']));
}

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';

const messagesOf = (items: Array<{ entry?: { model?: Array<{ role: string; content: unknown }> } }>) =>
  items.flatMap((i) => i.entry?.model ?? []).filter((m) => m.role !== 'toolResult' && textOf(m.content)).map((m) => ({ role: m.role, text: textOf(m.content) }));

const askRow = (a: AskSummary) => [a.id, a.type, a.createdAt, a.toolCall?.tool ?? a.prompt?.question];

// The judge's rule: a gate or positive check fails when not fully met, a pitfall (negative weight) when it showed up.
const checkFailed = (c: VerdictCheck) => c.met !== null && (c.weight === 'gate' || c.weight > 0 ? c.met < 1 : c.met > 0);
const oneLine = (s: string, max = 120) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };

// The ledger's null is both a judge at work and a kind nobody judges, so only a verdict given is shown.
function verdictsOf(newest: ArtifactSummary[], ledger: LedgerEntry[]) {
  const verdicts = newest.flatMap((a) => {
    const verdict = ledger.find((l) => l.kind === a.kind && l.version === a.version)?.verdict;
    return verdict ? [{ kind: a.kind, version: a.version, verdict }] : [];
  });
  const lines = verdicts.length ? [] : ['none'];
  lines.push(...verdicts.flatMap(({ kind, version, verdict: v }) => [
    [`${kind} v${version}`, v.passed ? 'passed' : v.limitReached ? `failed, released at the ${v.cap === 'gates' ? 'gate' : 'revision'} limit` : 'failed', `score ${+v.score.toFixed(2)}`, v.rubric, v.gatesFailed?.length && `gates failed: ${v.gatesFailed.join(', ')}`].filter(Boolean).join('  '),
    ...v.checks.filter(checkFailed).map((c) => `  ${c.criterion}.${c.id}: ${oneLine(c.notes?.[0] ?? c.label ?? '')}`),
  ]));
  return { verdicts, lines };
}

async function summary(c: Client, key: string, n: number, judged?: boolean): Promise<{ data: object; lines: string[] }> {
  const session = await known(c, key);
  const [asks, artifacts, messages, ledger] = await Promise.all([
    whole((p) => c.asks(p, key), 'asks', { q: 'state:pending' }), whole((p) => c.artifacts(p, key), 'artifacts'), c.messages(key, n),
    judged ? c.ledger(key) : undefined,
  ]);
  // The list is newest first, so a kind's first row is its newest version.
  const newest = new Map<string, ArtifactSummary>();
  for (const a of artifacts) if (!newest.has(a.kind)) newest.set(a.kind, a);
  const judgedBy = ledger && verdictsOf([...newest.values()], ledger);
  const lines = [
    `${session.key}  ${session.agent}  ${session.state}${session.title ? `  ${session.title}` : ''}`,
    '', 'Artifacts', table([...newest.values()].map((a) => [a.kind, `v${a.version}`, a.sealedAt, a.summary]), ['KIND', 'VERSION', 'SEALED', 'SUMMARY']),
    ...(judgedBy ? ['', 'Verdicts', ...judgedBy.lines] : []),
    '', 'Asks', table(asks.map(askRow), ['ID', 'TYPE', 'ASKED', 'WHAT']),
    '', 'Last messages', ...messages.map((m) => `${m.role}: ${m.text}`),
  ];
  return { data: { session, asks, artifacts, messages, ...(judgedBy && { verdicts: judgedBy.verdicts }) }, lines };
}

async function show(c: Client, [key]: string[], o: Opts, out: Out): Promise<Result> {
  if (!key) throw usageError('usage: quack show [-f] [--verdict] [--messages N] <key>');
  const n = Number(o.messages ?? 5);
  // The session server returns at most 200; refusing more beats printing fewer than asked.
  if (!Number.isInteger(n) || n < 1 || n > 200) throw usageError('--messages takes 1 to 200');
  const { data, lines } = await summary(c, key, n, o.verdict);
  if (!o.follow) return { data, text: lines.join('\n') };
  out.stdout(lines.join('\n'));
  // shortcut: the socket's first window is the baseline, so a line between the read above and it, or one a sliding window
  // drops mid-run, is not printed; fine for tailing.
  let seen: number | undefined;
  await c.follow(key, (items) => {
    if (!items) return;
    const now = messagesOf(items);
    if (seen !== undefined) for (const m of now.slice(seen)) out.stdout(`${m.role}: ${m.text}`);
    seen = Math.max(seen ?? 0, now.length);
  });
  return { data, text: '', streamed: true };
}

// With -p the run is waited for and only the answer is printed, so the output pipes; a run that does not finish exits 1.
async function started(c: Client, key: string, text: string, o: Opts, agent?: string): Promise<Result> {
  const r = await c.invoke(key, text, { agent, wait: o.print });
  if (!o.print) return { data: { key, ...r }, text: key };
  if (r.status !== 'done') throw new ApiError(`run ${r.status}${r.reason ? `: ${r.reason}` : ''}${r.detail ? ` (${r.detail})` : ''}`, -1);
  return { data: { key, ...r }, text: r.answer ?? '' };
}

// An invocation of a known key is a send, so `new --key` refuses one that exists.
async function absent(c: Client, key: string) {
  try {
    await c.session(key);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return;
    throw e;
  }
  throw usageError(`session ${key} exists; send to it with quack send`);
}

async function newSession(c: Client, pos: string[], o: Opts, out: Out): Promise<Result> {
  if (!pos.length) throw usageError('usage: quack new [--agent A] [--key K] [-p] <text>');
  // Pages find their sessions by key prefix (Contract Studio reads contracts:*), as the web and home actions mint them.
  const key = o.key ?? `${o.agent ?? 'ui'}:${randomUUID()}`;
  if (o.key) await absent(c, key);
  if (o.print) out.stderr(`session ${key}`);
  return started(c, key, pos.join(' '), o, o.agent);
}

// A steer goes into the running turn; a plain send queues behind it as a follow-up, which withdraw takes back by this id.
async function send(c: Client, [key, ...text]: string[], o: Opts, whenBusy?: 'steer'): Promise<Result> {
  if (!key || !text.length) throw usageError(`usage: quack ${whenBusy ?? 'send [-p]'} <key> <text>`);
  await known(c, key);
  if (o.print && !whenBusy) return started(c, key, text.join(' '), o);
  const r = await c.send(key, text.join(' '), whenBusy);
  return { data: r, text: r.submissionId };
}

async function withdraw(c: Client, [key, id]: string[]): Promise<Result> {
  if (!key || !id) throw usageError('usage: quack withdraw <key> <id>');
  await known(c, key);
  if (!(await c.withdraw(key, id))) throw new ApiError(`no queued message ${id} in ${key}`, 404);
  return ok({ withdrawn: id });
}

async function asks(c: Client, pos: string[], o: Opts): Promise<Result> {
  const data = await c.asks(page(o, and('state:pending', pos.length > 0 && `(${pos.join(' ')})`)), o.session);
  return listed(data, table(data.asks.map((a) => [a.session, ...askRow(a)]), ['SESSION', 'ID', 'TYPE', 'ASKED', 'WHAT']));
}

async function answer(c: Client, [key, id, ...choice]: string[], o: Opts): Promise<Result> {
  if (!key || !id || !choice.length) throw usageError('usage: quack answer <key> <askId> <choice> [--text T] [--reason R]');
  const r = await c.resolve(key, id, { choice: choice.join(' '), ...(o.text && { text: o.text }), ...(o.reason && { reason: o.reason }) });
  return { data: r, text: r.state === 'checking' ? 'checking: approved once its checks pass, else sent back to the agent with what they found' : 'ok' };
}

// An approval's answer with its choice filled in; a reason may also follow the id.
const decide = (choice: 'approve' | 'reject'): Command => ({
  usage: `${choice} <key> <askId> [reason]`,
  run: (c, [key = '', id = '', ...reason], o) => answer(c, [key, id, choice], { ...o, reason: o.reason ?? (reason.join(' ') || undefined) }),
});

async function artifacts(c: Client, [key]: string[], o: Opts): Promise<Result> {
  const data = await c.artifacts(page(o), key);
  return listed(data, table(data.artifacts.map((a) => [a.session, a.kind, `v${a.version}`, a.sealedAt, a.summary]), ['SESSION', 'KIND', 'VERSION', 'SEALED', 'SUMMARY']));
}

// The list is newest first, so one row is the newest version, or the one --version names.
async function artifact(c: Client, [key, kind]: string[], o: Opts): Promise<Result> {
  if (!key || !kind) throw usageError('usage: quack artifact <key> <kind> [--version N]');
  const q = and(`kind:${escapeTerm(kind)}`, o.version && `version:${escapeTerm(o.version)}`);
  const [found] = (await c.artifacts({ q, pageSize: '1' }, key)).artifacts;
  if (!found) throw new ApiError(`no ${kind} artifact${o.version ? ` version ${o.version}` : ''} in ${key}`, 404);
  return { data: found, text: found.content ?? '' };
}

// A body that is one list of flat rows, and at most a page token besides, reads as a table; anything else prints as JSON.
function rowsTable(data: unknown): string | undefined {
  const record = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : { list: data };
  const { nextPageToken: _next, ...rest } = record;
  const lists = Object.values(rest);
  const rows = lists.length === 1 && Array.isArray(lists[0]) ? lists[0] : undefined;
  if (!rows?.length || !rows.every((r): r is Record<string, unknown> => !!r && typeof r === 'object' && Object.values(r).every((v) => v === null || typeof v !== 'object'))) return undefined;
  const head = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined);
  return table(rows.map((r) => head.map((h) => cell(r[h]))), head.map((h) => h.toUpperCase()));
}

// Generic over every extension app: the path is the app's own, query included, so no app needs a command of its own.
async function app(c: Client, [name, route]: string[]): Promise<Result> {
  if (!name || !route) throw usageError('usage: quack app <name> <path>');
  const data = await c.app(name, route.startsWith('/') ? route : `/${route}`);
  if (data === null) throw new ApiError(`${name} answered ${route} with no JSON`, -1);
  const token = typeof data === 'object' && 'nextPageToken' in data && typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined;
  const next = token && `add pageToken=${encodeURIComponent(token)} to the path`;
  return { data, text: rowsTable(data) ?? JSON.stringify(data, null, 2), next };
}

const need = (n: number, usage: string) => (pos: string[]) => { if (pos.length < n) throw usageError(`usage: quack ${usage}`); };

// Wraps a one-key action: checks the arguments and, for ones that would start a session, that it exists.
const action = (usage: string, n: number, check: boolean, run: (c: Client, pos: string[]) => Promise<unknown>): Command => ({
  usage,
  run: async (c, pos) => {
    need(n, usage)(pos);
    if (check) await known(c, pos[0]!);
    return ok(await run(c, pos));
  },
});

// Writes the whole session as one JSON file; the default name is the key made safe for a file system.
async function exportSession(c: Client, [key, file]: string[]): Promise<Result> {
  if (!key) throw usageError('usage: quack export <key> [file]');
  await known(c, key);
  const path = file ?? `quack-${key.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`;
  const body = await c.exported(key);
  await writeFile(path, JSON.stringify(body, null, 2));
  return { data: body, text: `wrote ${path}` };
}

// /version is the distributor's cheapest read, and the commit field in its answer tells a distributor from any other server.
async function probe(c: Client, url: string): Promise<string> {
  const v = await c.version();
  if (!v || typeof v !== 'object' || !('commit' in v)) throw new ApiError(`${url} answered /version, but not as a quack distributor`, -1);
  const { commit, builtAt } = v as { commit?: string; builtAt?: string };
  return commit ? `${String(commit).slice(0, 12)}${builtAt ? ` built ${builtAt}` : ''}` : 'unknown (a dev build)';
}

async function edit(env: Env, change: (config: Config) => void) {
  const path = configPath(env);
  const config = await readConfig(path);
  change(config);
  await writeConfig(path, config);
}

const savedName = (config: Config, name: string | undefined, usage: string): string => {
  if (!name) throw usageError(`usage: quack server ${usage}`);
  if (!Object.hasOwn(config.servers, name)) throw new ApiError(`no saved server ${name}; see quack server list`, 404);
  return name;
};

type ServerCommand = (pos: string[], o: Opts, ctx: Ctx, c: Client) => Promise<Result>;
// The token is never printed, --json included; list says only whether one is saved.
const SERVER: Record<string, ServerCommand> = {
  add: async ([name, url], o, { env }) => {
    if (!name || !url) throw usageError('usage: quack server add <name> <url> [--token T]');
    if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) throw usageError('a server name is letters, digits, dots, dashes and underscores');
    const root = httpUrl(url);
    const version = await probe(client(root, o.token), root);
    await edit(env, (config) => { config.servers[name] = { url: root, ...(o.token && { token: o.token }) }; });
    return { data: { name, url: root, version }, text: `saved ${name}: ${root}, version ${version}` };
  },
  use: async ([name], _o, { env }) => {
    let url = '';
    await edit(env, (config) => { config.current = savedName(config, name, 'use <name>'); url = config.servers[config.current]!.url; });
    return { data: { current: name, url }, text: `current server: ${name} ${url}` };
  },
  remove: async ([name], _o, { env }) => {
    await edit(env, (config) => {
      delete config.servers[savedName(config, name, 'remove <name>')];
      if (config.current === name) delete config.current;
    });
    return ok({ removed: name });
  },
  list: async (_pos, o, { env }) => {
    const config = await readConfig(configPath(env));
    const servers = Object.entries(config.servers).map(([name, s]) => ({ name, url: s.url, current: name === config.current, token: !!s.token }));
    const data = { current: config.current ?? null, servers };
    if (o.keys) return { data, text: servers.map((s) => s.name).join('\n') };
    if (!servers.length) return { data, text: 'no saved servers; add one with quack server add <name> <url>' };
    return { data, text: table(servers.map((s) => [s.current ? '*' : '', s.name, s.url, s.token ? 'saved' : '']), ['', 'NAME', 'URL', 'TOKEN']) };
  },
  // Where this command would go, by the same precedence as every other command.
  '': async (_pos, _o, { target: t }, c) => {
    const where = { server: t.from, url: t.url };
    try {
      const version = await probe(c, t.url);
      return { data: { ...where, reachable: true, version }, text: `${t.from}  ${t.url}  reachable, version ${version}` };
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      return { data: { ...where, reachable: false, error: e.message }, text: `${t.from}  ${t.url}  unreachable: ${e.message}` };
    }
  },
};

const SERVER_USAGE = 'server [add <name> <url> [--token T] | use <name> | list [--keys] | remove <name>]';

async function server(c: Client, [sub = '', ...pos]: string[], o: Opts, ctx: Ctx): Promise<Result> {
  const command = Object.hasOwn(SERVER, sub) ? SERVER[sub] : undefined;
  if (!command) throw usageError(`usage: quack ${SERVER_USAGE}`);
  return command(pos, o, ctx, c);
}

const EXTENSIONS_USAGE = 'extensions [list|graph|search <query>|load <name>|unload <name> [--cascade]|install <spec> [--no-load]|remove <name> [--cascade]]';

async function extensionsCmd(c: Client, [sub = 'list', ...rest]: string[], o: Opts): Promise<Result> {
  if (sub === 'list') {
    const data = await c.extensions();
    const rows = data.nodes.map((n) => [n.name, n.state, n.source, [...n.requires, ...n.peers].join(',') || '-', n.dependents.join(',') || '-']);
    return { data, text: table(rows, ['NAME', 'STATE', 'SOURCE', 'REQUIRES', 'DEPENDENTS']) };
  }
  if (sub === 'graph') {
    const data = await c.extensions();
    const states = new Map(data.nodes.map((n) => [n.name, n.state]));
    return { data, text: formatGraphMermaid(data.nodes, data.edges, states) };
  }
  if (sub === 'search') {
    const q = rest.join(' ').trim();
    if (!q) throw usageError('usage: quack extensions search <query>');
    const data = await c.searchExtensions(q);
    const rows = data.results.map((r) => [r.name, r.version, r.description]);
    return { data, text: rows.length ? table(rows, ['NAME', 'VERSION', 'DESCRIPTION']) : `no extensions found for "${q}"` };
  }
  const [arg] = rest;
  if (!arg) throw usageError(`usage: quack ${EXTENSIONS_USAGE}`);
  if (sub === 'load') return ok(await c.loadExtension(arg));
  if (sub === 'unload') return ok(await c.unloadExtension(arg, Boolean(o.cascade)));
  if (sub === 'install') return ok(await c.installExtension(arg, !o['no-load']));
  if (sub === 'remove') return ok(await c.removeExtension(arg, Boolean(o.cascade)));
  throw usageError(`usage: quack ${EXTENSIONS_USAGE}`);
}

const COMMANDS: Record<string, Command> = {
  sessions: { usage: 'sessions [--state running|needs_you|failed|done] [--agent A] [--order-by F] [--page-size N] [--page-token T] [--keys] [q]', run: sessions },
  show: { usage: 'show [-f] [--verdict] [--messages N] <key>', run: show },
  new: { usage: 'new [--agent A] [--key K] [-p] <text>', run: newSession },
  send: { usage: 'send [-p] <key> <text>', run: (c, pos, o) => send(c, pos, o) },
  steer: { usage: 'steer <key> <text>', run: (c, pos, o) => send(c, pos, o, 'steer') },
  withdraw: { usage: 'withdraw <key> <id>', run: withdraw },
  stop: action('stop <key>', 1, true, (c, [k]) => c.abort(k!)),
  resume: action('resume <key>', 1, true, (c, [k]) => c.resume(k!)),
  rename: action('rename <key> <title>', 2, false, (c, [k, ...t]) => c.rename(k!, t.join(' '))),
  archive: action('archive <key>', 1, false, (c, [k]) => c.archive(k!)),
  unarchive: action('unarchive <key>', 1, false, (c, [k]) => c.unarchive(k!)),
  delete: action('delete <key>', 1, false, (c, [k]) => c.remove(k!)),
  export: { usage: 'export <key> [file]', run: exportSession },
  asks: { usage: 'asks [--session K] [--page-size N] [--page-token T] [q]', run: asks },
  answer: { usage: 'answer <key> <askId> <choice> [--text T] [--reason R]', run: answer },
  approvals: { usage: 'approvals', run: (c, _pos, o) => asks(c, ['type:approval'], o) },
  approve: decide('approve'),
  reject: decide('reject'),
  artifacts: { usage: 'artifacts [--page-size N] [--page-token T] [<key>]', run: artifacts },
  artifact: { usage: 'artifact <key> <kind> [--version N]', run: artifact },
  app: { usage: 'app <name> <path>', run: app },
  server: { usage: SERVER_USAGE, run: (c, pos, o, _out, ctx) => server(c, pos, o, ctx) },
  completion: { usage: 'completion bash|zsh', run: async (_c, pos) => completion(pos) },
  eval: { usage: 'eval <args>', run: async () => { throw usageError('eval takes its own arguments: quack eval <command> ...'); } },
  agents: { usage: 'agents', run: async (c) => { const list = await c.agents(); return { data: { agents: list }, text: table(list.map((a) => [a.name, a.version]), ['NAME', 'VERSION']) }; } },
  extensions: { usage: EXTENSIONS_USAGE, run: (c, pos, o) => extensionsCmd(c, pos, o) },
  config: { usage: CONFIG_USAGE, run: (c, pos, o, out) => configCmd(c, pos, o, out) },
  onboard: { usage: ONBOARD_USAGE, run: (c, _pos, o, out) => onboardCmd(c, o, out) },
};

// Static: the subcommand list and, after a key-taking command, the live keys from `quack sessions --keys`; server names from `quack server list --keys`.
function completion([shell]: string[]): Result {
  if (shell !== 'bash' && shell !== 'zsh') throw usageError('usage: quack completion bash|zsh');
  const names = Object.keys(COMMANDS).join(' ');
  const keyed = Object.entries(COMMANDS).filter(([, c]) => c.usage.includes('<key>')).map(([n]) => n).join('|');
  const script = [
    ...(shell === 'zsh' ? ['autoload -U +X bashcompinit && bashcompinit'] : []),
    '_quack() {',
    `  if [ "$3" = --server ]; then COMPREPLY=($(compgen -W "$(quack server list --keys 2>/dev/null)" -- "$2"))`,
    `  elif [ "$COMP_CWORD" -eq 1 ]; then COMPREPLY=($(compgen -W "${names}" -- "$2"))`,
    `  elif [ "\${COMP_WORDS[1]}" = server ]; then`,
    `    if [ "$COMP_CWORD" -eq 2 ]; then COMPREPLY=($(compgen -W "${Object.keys(SERVER).filter(Boolean).join(' ')}" -- "$2"))`,
    `    else case "\${COMP_WORDS[2]}" in use|remove) COMPREPLY=($(compgen -W "$(quack server list --keys 2>/dev/null)" -- "$2"));; esac; fi`,
    `  else case "\${COMP_WORDS[1]}" in ${keyed}) COMPREPLY=($(compgen -W "$(quack sessions --keys 2>/dev/null)" -- "$2"));; esac; fi`,
    '}',
    'complete -F _quack quack',
  ].join('\n');
  return { data: { shell, script }, text: script };
}

const EVAL = fileURLToPath(new URL('../../eval/src/main.ts', import.meta.url));
type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
const ENDS = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'] as const;
// Eval has its own flags, so it gets the raw arguments before this parser sees them. It reads no stdin, and it
// ends with this process: a child left holding inherited pipes keeps whoever reads them waiting.
const evalPassthrough = (args: string[], env: Env, spawnChild: Spawn) => new Promise<number>((resolve) => {
  const child = spawnChild(process.execPath, [EVAL, ...args], { stdio: ['ignore', 'inherit', 'inherit'], env });
  const stop = () => child.kill();
  for (const e of ENDS) process.once(e, stop);
  child.on('close', (code) => {
    for (const e of ENDS) process.off(e, stop);
    resolve(code ?? 1);
  });
});

const help = (t: Target) => [
  'usage: quack [--url URL | --server NAME] [--json] <command>', '', ...Object.values(COMMANDS).map((c) => `  quack ${c.usage}`), '',
  `The server is --url, else --server NAME, else $QUACK_URL, else the current saved server (quack server use), else ${DEFAULT_URL}.`,
  'A saved server sends its saved token, else $QUACK_ADMIN_TOKEN is sent when set.',
  `Server now: ${t.from} ${t.url}`,
].join('\n');

const string = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const OPTIONS = {
  state: string, agent: string, key: string, version: string, session: string, server: string, token: string, text: string, reason: string, messages: string, 'order-by': string, 'page-size': string, 'page-token': string,
  name: string, api: string, env: string, file: string, 'api-key-env': string, 'api-key-file': string, id: string, model: string, permissions: string,
  json: flag, url: string, help: { ...flag, short: 'h' }, print: { ...flag, short: 'p' }, follow: { ...flag, short: 'f' }, keys: flag, verdict: flag, cascade: flag, 'no-load': flag, stdin: flag, 'api-key-stdin': flag,
} as const;

type ArgToken = { kind: string; name?: string; value?: string; index: number };

// Commands that take a provider `--url` treat `--url` before the command name as the distributor URL and after it as the provider URL.
function splitUrlFlag(tokens: readonly ArgToken[], name: string | undefined, pos: string[], fallbackUrl: string | undefined) {
  const takesProviderUrl = name === 'onboard' || (name === 'config' && pos[0] === 'provider' && pos[1] === 'add');
  if (!takesProviderUrl) return { targetUrl: fallbackUrl, cmdUrl: fallbackUrl };
  const cmdIndex = tokens.find((tok) => tok.kind === 'positional')?.index ?? 0;
  let targetUrl: string | undefined;
  let cmdUrl: string | undefined;
  for (const tok of tokens) {
    if (tok.kind === 'option' && tok.name === 'url') {
      if (tok.index < cmdIndex) targetUrl = tok.value;
      else cmdUrl = tok.value;
    }
  }
  return { targetUrl, cmdUrl };
}

function print(result: Result, json: boolean | undefined, out: Out) {
  if (!result.streamed) out.stdout(json ? JSON.stringify(result.data, null, 2) : result.text);
  if (result.next && !json) out.stderr(`next page: ${result.next}`);
}

/** Exit codes: 0 ok, 1 API or usage error, 2 not found. */
export async function run(argv: string[], env: Record<string, string | undefined>, out: Out, spawnChild: Spawn = spawn): Promise<number> {
  if (argv[0] === 'eval') return evalPassthrough(argv.slice(1), env, spawnChild);
  try {
    const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS, tokens: true });
    const [name, ...pos] = positionals;
    const command = name ? COMMANDS[name] : undefined;
    const { targetUrl, cmdUrl } = splitUrlFlag(tokens as ArgToken[], name, pos, values.url);
    const t = await target({ url: targetUrl, server: values.server }, env);
    // A server subcommand reads the config itself and says what is wrong with it.
    if (t.warning && !(name === 'server' && pos.length)) out.stderr(`quack: ${t.warning}`);
    if (values.help || !name) {
      out.stdout(help(t));
      return 0;
    }
    if (!command) throw usageError(`unknown command ${name}; try --help`);
    const result = await command.run(client(t.url, t.token), pos, { ...values, url: cmdUrl }, out, { env, target: t });
    print(result, values.json, out);
    return 0;
  } catch (e) {
    out.stderr(`quack: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof ApiError && e.status === 404 ? 2 : 1;
  }
}

if (import.meta.main) process.exitCode = await run(process.argv.slice(2), process.env, { stdout: (s) => console.log(s), stderr: (s) => console.error(s) });
