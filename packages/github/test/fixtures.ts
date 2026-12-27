import { execFileSync } from 'node:child_process';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { manifest as judgeManifest } from '@quack/judge';
import { Approvals, resolveApproval, type Approval } from '@quack/sdk';
import { listenServer, tempDirs } from '@quack/sdk/testing';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import { githubSessionExtensions } from '../src/index.ts';

const dirs = tempDirs();
const cleanups: Array<() => Promise<void> | void> = [];
export async function cleanup() {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  dirs.cleanup();
}
export const tmp = async () => dirs.make('quack-gh-');
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
export const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();

const DEFAULT_BASE = { 'AGENTS.md': '# Conventions\nComments stay at two lines.\n', 'app.ts': 'export const a = 1;\n' };
const DEFAULT_HEAD = { 'app.ts': 'export const a = 2;\n' };

let defaultRemoteTemplate: Promise<{ root: string; head: string }> | undefined;

async function buildRemote(base: Record<string, string>, change: Record<string, string>) {
  const root = await tmp();
  const work = await tmp();
  for (const files of [base, change]) {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), text);
    }
    if (files === base) {
      sh(work, 'init', '-q', '-b', 'main');
      sh(work, 'add', '.');
      sh(work, 'commit', '-qm', 'base');
    } else {
      sh(work, 'commit', '-qam', 'change');
    }
  }
  const head = sh(work, 'rev-parse', 'HEAD');
  sh(root, 'init', '-q', '--bare', 'acme/widgets.git');
  sh(work, 'push', '-q', join(root, 'acme/widgets.git'), 'HEAD~1:refs/heads/main', `${head}:refs/pull/7/head`);
  return { root, head };
}

/** A local "github.com": bare acme/widgets.git with main and refs/pull/7/head; by default the PR changes app.ts line 1. */
export async function remotes(base: Record<string, string> = DEFAULT_BASE, change: Record<string, string> = DEFAULT_HEAD) {
  if (base === DEFAULT_BASE && change === DEFAULT_HEAD) {
    defaultRemoteTemplate ??= buildRemote(DEFAULT_BASE, DEFAULT_HEAD).catch((err) => { defaultRemoteTemplate = undefined; throw err; });
    const tpl = await defaultRemoteTemplate;
    const root = await tmp();
    await cp(tpl.root, root, { recursive: true });
    return { base: `file://${root}`, head: tpl.head };
  }
  const built = await buildRemote(base, change);
  return { base: `file://${built.root}`, head: built.head };
}

export async function listen(server: Server) {
  server.listen(0);
  cleanups.push(() => { server.closeAllConnections?.(); server.close(); });
  await new Promise((r) => server.once('listening', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type OpenSession = Awaited<ReturnType<typeof openSession>>;

async function waitForApproval(
  session: OpenSession,
  match: (a: Approval) => boolean = () => true,
): Promise<Approval & { id: string }> {
  await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, BACKGROUND_CONTEXT);
  const watch = (await session.harness.watchDoc(Approvals, session.root.id, BACKGROUND_CONTEXT))!;
  const find = () => {
    const hit = Object.entries(watch.value?.items ?? {}).find(([, a]) => !a.verdict && !a.withdrawn && match(a));
    return hit ? { id: hit[0], ...hit[1] } : undefined;
  };
  try {
    return await new Promise<Approval & { id: string }>((resolve) => {
      const hit = find();
      if (hit) return resolve(hit);
      watch.start(async () => { const next = find(); if (next) resolve(next); });
    });
  } finally {
    await watch.stop();
  }
}

export async function answerApproval(
  session: OpenSession,
  decision: 'approve' | 'reject',
  opts: { match?: (a: Approval) => boolean; reason?: string; by?: string } = {},
) {
  const pending = await waitForApproval(session, opts.match);
  await resolveApproval(
    session.root,
    pending.id,
    { decision, by: { kind: 'person', name: opts.by ?? 'operator' }, reason: opts.reason ?? (decision === 'reject' ? 'not now' : undefined) },
    BACKGROUND_CONTEXT,
  );
  return pending;
}

export const call = (name: string, args: Record<string, unknown> = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' });

export const record = (seen: string[], next: () => ReturnType<typeof fauxAssistantMessage>) =>
  (c: { messages: unknown[] }) => (seen.push(JSON.stringify(c.messages.at(-1))), next());

export async function fakeClef(
  answerFn: (instructions: string, item?: Record<string, unknown>, state?: Record<string, unknown>) => number,
  opts: { calls?: string[]; onState?: (state: Record<string, unknown>) => void } = {},
) {
  const srv = await listenServer((req, res) => {
    void (async () => {
      const raw = Buffer.concat(await Array.fromAsync(req) as Buffer[]).toString();
      const { state, questions } = JSON.parse(raw) as {
        state: { asks?: string[]; items?: Record<string, unknown>[] } & Record<string, unknown>;
        questions: Record<string, { instructions: string }>;
      };
      opts.onState?.(state);
      const answers = Object.fromEntries(Object.entries(questions).map(([q, { instructions }]) => {
        const m = /About items\[(\d+)\]: answer asks\[(\d+)\]\./.exec(instructions);
        const m2 = !m ? /About items\[(\d+)\]: (.*)/.exec(instructions) : null;
        const text = m ? (state.asks?.[Number(m[2])] ?? instructions) : m2 ? m2[2]! : instructions;
        const item = m ? state.items?.[Number(m[1])] : m2 ? state.items?.[Number(m2[1])] : undefined;
        opts.calls?.push(text);
        return [q, { type: 'noul', noul: answerFn(text, item, state) }];
      }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers, usage: { input_tokens: 200, output_tokens: 0 } }));
    })();
  });
  cleanups.push(srv.close);
  return `${srv.url}/v1`;
}

export function fauxJudge(
  decide: (question: string) => { choice: 'yes' | 'no'; confidence: number; reason: string },
  count = 50,
) {
  const judge = fauxProvider({ provider: 'judge', models: [{ id: 'j' }] });
  const answer: FauxResponseStep = (c) => {
    const text = (c.messages.at(-1) as { content: string }).content;
    const batch = [...text.matchAll(/^- q(\d+): (.*)$/gm)].map((m) => [`q${m[1]}`, decide(m[2]!)]);
    return fauxAssistantMessage(JSON.stringify(batch.length ? Object.fromEntries(batch) : decide(text)));
  };
  judge.setResponses(Array.from({ length: count }, () => answer));
  return judge;
}

export async function openGithubSession(opts: {
  responses: (ctx: { repo: () => string; workspace: () => string; seen: string[]; live: Record<string, unknown>; bare: string; head: string; session: () => OpenSession }) => FauxResponseStep[];
  pr?: Record<string, unknown>;
  issue?: Record<string, unknown>;
  faults?: { loseFirstReview?: boolean };
  clefUrl?: string;
  judgeModel?: ReturnType<typeof fauxProvider>;
  maxRevisions?: number;
  prDelivery?: { pushMode?: 'on_approval' | 'on_rubric_pass'; draft?: boolean; autoLabel?: string[] };
}) {
  const { base, head } = await remotes();
  const live: Record<string, unknown> = { headSha: head, ...opts.pr };
  const service = await fakeService(head, live, opts.issue, opts.faults);
  const seen: string[] = [];
  const bare = join(fileURLToPath(base), 'acme/widgets.git');
  let session!: OpenSession;

  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses(opts.responses({
    repo: () => join(session.workspace, 'repo'),
    workspace: () => session.workspace,
    seen, live, bare, head,
    session: () => session,
  }));

  let models: ReturnType<typeof createModels>;
  const extraExt: Array<Parameters<typeof openSession>[0]['agent']['extensions']>[0] = [];
  if (opts.clefUrl) {
    process.env.QUACK_CLEF_KEY = 'none';
    models = buildModels(parseDeployment({ defaultModel: 'clef/clef', providers: { clef: { baseUrl: opts.clefUrl, api: 'systemone', apiKeyEnv: 'QUACK_CLEF_KEY', models: { clef: { contextWindow: 8192 } } } } }));
    models.setProvider(faux.provider);
    if (opts.judgeModel) models.setProvider(opts.judgeModel.provider);
    const judgeCfg = {
      maxRevisions: opts.maxRevisions ?? 2,
      decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 },
      ...(opts.judgeModel ? { judgeModel: { provider: 'judge', modelId: 'j' } } : {}),
    };
    extraExt.push(...(await judgeManifest.session!(judgeCfg, {}, [])));
  } else {
    models = createModels();
    models.setProvider(faux.provider);
  }
  const m = faux.getModel();
  const extensions = [CodingTools, ...extraExt, ...githubSessionExtensions({ serviceUrl: service.url, serviceToken: 'svc', gitBaseUrl: base, ...(opts.prDelivery ? { prDelivery: opts.prDelivery } : {}) })];
  session = await openSession({ dir: await tmp(), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions } });
  return { session, service, bare, head, seen, live };
}

/** Faked session-facing service API (PR metadata, credentials, reviews, issue #12 when given, idempotent requestId, and loseFirstReview fault). */
export async function fakeService(head: string, extra: Record<string, unknown> = {}, issue?: Record<string, unknown>, faults: { loseFirstReview?: boolean } = {}) {
  const posted: Array<{ requestId: string; commitId?: string; event?: string; body: string; fallbackBody?: string; comments: Array<{ path: string; line: number; body: string }> }> = [];
  const opened: Array<{ head: string; base: string; title: string; body: string; draft?: boolean; labels?: string[] }> = [];
  const edited: Array<{ path?: string; title: string; body: string }> = [];
  const comments: Array<{ body: string; requestId: string; sessionKey?: string }> = [];
  const handleIssue = (url: string | undefined, method: string | undefined, raw: string): [number, unknown] | undefined => {
    if (!issue) return undefined;
    if (url === '/pulls/acme/widgets/12') return [404, {}];
    if (url === '/issues/acme/widgets/12') return [200, issue];
    if (url === '/issues/acme/widgets/12/comments' && method === 'POST') {
      comments.push(JSON.parse(raw));
      return [201, { id: comments.length, url: `https://github.com/acme/widgets/issues/12#issuecomment-${comments.length}` }];
    }
    return undefined;
  };
  const handleReview = (raw: string): [number, unknown] => {
    const r = JSON.parse(raw);
    const repeat = posted.some((p) => p.requestId === r.requestId);
    posted.push(r);
    if (faults.loseFirstReview && posted.length === 1) return [502, { error: 'github POST: socket hang up' }];
    return [repeat ? 200 : 201, { id: 9, url: 'https://github.com/acme/widgets/pull/7#pullrequestreview-9' }];
  };
  const url = await listen(
    createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== 'Bearer svc') return res.writeHead(401).end('{}');
        const raw = Buffer.concat(await Array.fromAsync(req) as Buffer[]).toString();
        if (req.url?.startsWith('/git-credential')) return res.writeHead(200).end(JSON.stringify({ username: 'x-access-token', token: 'ghs_from_service', expiresAt: '2099-01-01T00:00:00Z' }));
        if (req.method === 'PATCH') {
          edited.push({ path: req.url, ...JSON.parse(raw) });
          return res.writeHead(200).end(JSON.stringify({ url: 'https://github.com/acme/widgets/pull/7' }));
        }
        if (req.url === '/pulls/acme/widgets' && req.method === 'POST') {
          opened.push(JSON.parse(raw));
          return res.writeHead(201).end(JSON.stringify({ number: 13, url: 'https://github.com/acme/widgets/pull/13' }));
        }
        const issueReply = handleIssue(req.url, req.method, raw);
        if (issueReply) return res.writeHead(issueReply[0]).end(JSON.stringify(issueReply[1]));
        if (req.url === '/pulls/acme/widgets/7/reviews') {
          const [status, body] = handleReview(raw);
          return res.writeHead(status).end(JSON.stringify(body));
        }
        const pr = { owner: 'acme', repo: 'widgets', number: 7, title: 'Bump a', body: 'Fixes #3', author: 'dev', state: 'open', headSha: head, headRef: 'bump', baseRef: 'main', checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }], linkedIssues: [{ number: 3, title: 'a should be 2', body: 'It is 1.' }], ...extra };
        res.writeHead(200).end(JSON.stringify(pr));
      })();
    }),
  );
  return { url, posted, opened, edited, comments };
}
