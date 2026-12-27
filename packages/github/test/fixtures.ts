import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Approvals, resolveApproval, type Approval } from '@quack/sdk';
import type { openSession } from '@quack/session';

const dirs: string[] = [];
const servers: Server[] = [];
export async function cleanup() {
  servers.forEach((s) => s.close());
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
}
export const tmp = async () => { const d = await mkdtemp(join(tmpdir(), 'quack-gh-')); dirs.push(d); return d; };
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
  servers.push(server.listen(0));
  await new Promise((r) => server.once('listening', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// Waits for the first open approval via document watch, then answers it as an operator would.
export async function answerApproval(session: Awaited<ReturnType<typeof openSession>>, decision: 'approve' | 'reject') {
  await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, BACKGROUND_CONTEXT);
  const watch = (await session.harness.watchDoc(Approvals, session.root.id, BACKGROUND_CONTEXT))!;
  let pending: Approval & { id: string };
  try {
    pending = await new Promise<Approval & { id: string }>((resolve) => {
      const find = () => {
        const hit = Object.entries(watch.value?.items ?? {}).find(([, a]) => !a.verdict && !a.withdrawn);
        return hit ? { id: hit[0], ...hit[1] } : undefined;
      };
      if (find()) return resolve(find()!);
      watch.start(async () => { if (find()) resolve(find()!); });
    });
  } finally {
    await watch.stop();
  }
  await resolveApproval(session.root, pending.id, { decision, by: { kind: 'person', name: 'operator' }, reason: decision === 'reject' ? 'not now' : undefined }, BACKGROUND_CONTEXT);
  return pending;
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
        let raw = '';
        for await (const c of req) raw += c;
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
