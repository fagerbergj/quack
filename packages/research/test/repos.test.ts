import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { asJudged, captureCase, openBlobStore, readSession, type JudgeCaseBody } from '@quack/eval';
import { buildEvidence, codeResults, manifest as judgeManifest, type Inputs } from '@quack/judge';
import { Artifacts } from '@quack/sdk';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import { inputsOf, manifest, recordedReportInputs, reportDeclaration, reportInputs, researchRubric, researchSessionExtensions, validateReport } from '../src/index.ts';
import { linksRetrieved, type FetchLog } from '../src/links.ts';
import { summarizeReport } from '../src/report.ts';
import {
  citedRepoRefs,
  liveVerifiedRepos,
  parseGitHubBlobUrl,
  parseRepoId,
  parseRepoLink,
  recordedVerifiedRepos,
} from '../src/repos.ts';

const dirs: string[] = [];
after(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const COMMIT_1_SEC = 1_700_000_000;
const SESSION_START_SEC = 1_700_000_100;

function git(cwd: string, args: string[], dateSec = COMMIT_1_SEC) {
  const iso = `${dateSec} +0000`;
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_AUTHOR_DATE: iso,
      GIT_COMMITTER_DATE: iso,
    },
  });
}

async function makeOriginRepo(files: Record<string, string>, dateSec = COMMIT_1_SEC): Promise<string> {
  const dir = await tempDir('quack-origin-');
  git(dir, ['init', '-b', 'main', '-q'], dateSec);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  git(dir, ['add', '.'], dateSec);
  git(dir, ['commit', '-qm', 'initial'], dateSec);
  return dir;
}

test('parseRepoId, parseRepoLink, and parseGitHubBlobUrl resolve valid paths and reject traversal, .git, and malformed refs', () => {
  assert.deepEqual(parseRepoId('acme/widgets/src/index.ts'), {
    id: 'repo:acme/widgets/src/index.ts',
    path: 'repos/acme/widgets/src/index.ts',
    owner: 'acme',
    repo: 'widgets',
    filePath: 'src/index.ts',
  });
  assert.equal(parseRepoId('acme/widgets/src/index.ts:10-25')?.path, 'repos/acme/widgets/src/index.ts');
  assert.equal(parseRepoId('acme/widgets/src/index.ts#L10-L25')?.path, 'repos/acme/widgets/src/index.ts');
  assert.equal(parseRepoId('acme/widgets/.github/workflows/ci.yml')?.path, 'repos/acme/widgets/.github/workflows/ci.yml');
  assert.equal(parseRepoId('acme_1/my-repo.js/file..v2.ts')?.path, 'repos/acme_1/my-repo.js/file..v2.ts');

  for (const bad of [
    'acme/widgets',
    '../etc/passwd',
    'acme/widgets/../../etc/passwd',
    'acme/widgets/./index.ts',
    'acme/widgets/.git/config',
    'acme/widgets/.GIT/HEAD',
    '/acme/widgets/a.ts',
    'acme/widgets/a\\b.ts',
    'acme/widgets/a\0b.ts',
    'acme/widgets/a.ts?x=1',
    'acme/widgets/a.ts#section',
    '.hidden/widgets/a.ts',
  ]) assert.equal(parseRepoId(bad), undefined, `parseRepoId(${bad})`);

  assert.equal(parseRepoLink('repos/acme/widgets/src/index.ts')?.path, 'repos/acme/widgets/src/index.ts');
  assert.equal(parseRepoLink('./repos/acme/widgets/src/index.ts#L5-L12')?.path, 'repos/acme/widgets/src/index.ts');
  assert.equal(parseRepoLink('repos/acme/widgets/docs/hello%20world.md')?.filePath, 'docs/hello world.md');

  for (const bad of [
    'src/index.ts',
    'repos/acme/widgets',
    'repos/acme/widgets/../../etc/passwd',
    'repos/acme/widgets/%2e%2e/secret',
    'repos/acme/widgets/a%2fb.ts',
    'repos/acme/widgets/.git/config',
    'repos/acme/widgets/a.ts?raw=1',
    'file:///etc/passwd',
    'https://github.com/acme/widgets/blob/main/a.ts',
  ]) assert.equal(parseRepoLink(bad), undefined, `parseRepoLink(${bad})`);

  assert.equal(parseGitHubBlobUrl('https://github.com/acme/widgets/blob/main/src/index.ts#L1-L5')?.path, 'repos/acme/widgets/src/index.ts');
  assert.equal(parseGitHubBlobUrl('https://www.github.com/acme/widgets/blob/abc1234/docs/my%20file.md')?.filePath, 'docs/my file.md');
  assert.equal(parseGitHubBlobUrl('http://github.com/acme/widgets/blob/HEAD/README.md')?.path, 'repos/acme/widgets/README.md');

  for (const bad of [
    'https://github.com/acme/widgets',
    'https://github.com/acme/widgets/issues/1',
    'https://github.com/acme/widgets/tree/main/src',
    'https://github.com/acme/widgets/blob/main/../../etc/passwd',
    'https://github.com/acme/widgets/blob/main/%2e%2e/secret',
    'https://github.com/acme/widgets/blob/main/.git/config',
    'https://example.com/acme/widgets/blob/main/a.ts',
    'not a url',
  ]) assert.equal(parseGitHubBlobUrl(bad), undefined, `parseGitHubBlobUrl(${bad})`);
});

test('citedRepoRefs extracts unique citations across marks, relative links, definitions, and GitHub blob URLs while skipping code', () => {
  const md = [
    '## Summary',
    'See [repo:acme/widgets/src/index.ts#L1-L5] and [README](repos/acme/widgets/README.md).',
    '',
    '## Findings',
    '- Duplicate link [index](https://github.com/acme/widgets/blob/main/src/index.ts).',
    '- Reference link [helper][h].',
    '',
    '[h]: repos/acme/widgets/src/helper.ts#L2',
    '',
    '`[repo:acme/widgets/in-inline.ts]`',
    '```',
    '[repo:acme/widgets/in-fence.ts]',
    'https://github.com/acme/widgets/blob/main/in-fence.ts',
    '```',
    '',
    '    [repo:acme/widgets/in-indented.ts]',
  ].join('\n');
  assert.deepEqual(
    citedRepoRefs(md).map((r) => r.id),
    ['repo:acme/widgets/src/index.ts', 'repo:acme/widgets/README.md', 'repo:acme/widgets/src/helper.ts'],
  );
});

test('validateReport, summarizeReport, and style checks handle cloned-repo citations cleanly', () => {
  const md = [
    '## Summary',
    'Widgets export `makeWidget` [repo:acme/widgets/src/index.ts#L1-L3] and document options in [README](repos/acme/widgets/README.md).',
    '',
    '## Assumptions',
    'Inspected `acme/widgets` on `main`.',
    '',
    '## Findings',
    '- Widgets validate names before returning [repo:acme/widgets/src/index.ts:1-3].',
    '- Options default to strict mode [repo:acme/widgets/README.md].',
  ].join('\n');
  assert.deepEqual(validateReport(md), []);
  assert.equal(summarizeReport(md), 'Widgets export makeWidget and document options in README.');

  assert.deepEqual(validateReport('## Summary\nSee [a](repos/acme/widgets/src/index.ts).\n## Assumptions\nNone.\n## Findings\n- Fact.\n'), []);
  assert.deepEqual(validateReport('## Summary\nSee https://github.com/acme/widgets/blob/main/src/index.ts.\n## Assumptions\nNone.\n## Findings\n- Fact.\n'), []);
  assert.equal(validateReport('## Summary\n`[repo:acme/widgets/src/index.ts]`\n## Assumptions\nNone.\n## Findings\n- Fact.\n').length, 1);
  assert.equal(validateReport('## Summary\n[repo:../etc/passwd]\n## Assumptions\nNone.\n## Findings\n- Fact.\n').length, 1);

  const ev = buildEvidence(reportDeclaration, inputsOf(md, [], [])).evidence;
  assert.equal(ev.no_purpose[0].state.opening, '## Summary\nWidgets export `makeWidget` and document options in README.');
  assert.deepEqual(ev.list_not_parallel, []);

  // Mixed-list opener strips [repo:...] marks just like [sN].
  const mixed = buildEvidence(reportDeclaration, inputsOf('## Findings\n- `makeWidget` validates names [repo:acme/widgets/src/index.ts].\n- Options default to strict mode [repo:acme/widgets/README.md].\n', [], [])).evidence;
  assert.equal(mixed.list_not_parallel[0].state.list, '- `makeWidget` validates names.\n- Options default to strict mode.');
});

test('links_retrieved accepts verified cloned repo citations in all forms and rejects fabricated paths, bad links, and file URLs', () => {
  const log: FetchLog = {
    fetched: [{ id: 's1', url: 'https://docs.example.com/spec' }],
    found: [],
    repos: [
      { id: 'repo:acme/widgets/src/index.ts', path: 'repos/acme/widgets/src/index.ts' },
      { id: 'repo:acme/widgets/README.md', path: 'repos/acme/widgets/README.md' },
    ],
  };
  const good = [
    '## Summary',
    'Per [spec](https://docs.example.com/spec) [s1], [repo:acme/widgets/src/index.ts#L1-L5], [README](repos/acme/widgets/README.md),',
    'and [blob](https://github.com/acme/widgets/blob/main/src/index.ts#L2). Also [jump](#findings) and mail a@b.test.',
  ].join('\n');
  assert.deepEqual(linksRetrieved(good, log), { met: 1 });

  const bad = [
    '## Summary',
    'Missing [repo:acme/widgets/src/ghost.ts], bad mark [repo:../etc/passwd],',
    'missing link [g](repos/acme/widgets/src/ghost.ts), bad rel [x](../secret.txt),',
    'file url [f](file:///etc/passwd), missing blob https://github.com/acme/widgets/blob/main/src/ghost.ts,',
    'and uncloned issue https://github.com/acme/widgets/issues/42.',
  ].join('\n');
  const res = linksRetrieved(bad, log);
  assert.equal(res.met, 0);
  assert.match(res.detail!, /\[repo:acme\/widgets\/src\/ghost\.ts\] does not exist in the workspace at repos\/acme\/widgets\/src\/ghost\.ts/);
  assert.match(res.detail!, /\[repo:\.\.\/etc\/passwd\] is not a valid cloned repo path/);
  assert.match(res.detail!, /repos\/acme\/widgets\/src\/ghost\.ts does not exist in the workspace/);
  assert.match(res.detail!, /\.\.\/secret\.txt is not a valid cloned repo link/);
  assert.match(res.detail!, /file:\/\/\/etc\/passwd is a local file URL/);
  assert.match(res.detail!, /https:\/\/github\.com\/acme\/widgets\/blob\/main\/src\/ghost\.ts was neither fetched, found, nor present in cloned repo at repos\/acme\/widgets\/src\/ghost\.ts/);
  assert.match(res.detail!, /https:\/\/github\.com\/acme\/widgets\/issues\/42 was neither fetched nor in a search result/);
});

test('recordedReportInputs handles a missing workspace reader without throwing and fails the link gate cleanly', async () => {
  const md = [
    '## Summary',
    'Widgets validate names [repo:acme/widgets/src/index.ts], per [README](repos/acme/widgets/README.md) and https://github.com/acme/widgets/blob/main/src/helper.ts.',
    '',
    '## Assumptions',
    'Exported session without workspace.',
    '',
    '## Findings',
    '- Validates names [repo:acme/widgets/src/index.ts].',
  ].join('\n');
  const session = {
    docs: {},
    artifacts: { 'research.report': [{ kind: 'research.report', version: 1, hash: 'h', content: md, sealedAt: 1000, verdict: null }] },
  };
  const inputs = await recordedReportInputs(session, md);
  assert.deepEqual(Object.keys(inputs), ['report', 'log']);
  assert.deepEqual(JSON.parse(inputs.log), { fetched: [], found: [], noWorkspace: true });

  const { evidence } = buildEvidence(reportDeclaration, inputs);
  const [gate] = codeResults(researchRubric, md, evidence);
  assert.equal(gate.met, 0);
  assert.match(gate.notes[0], /recording has no workspace reader to verify cited repo file: repos\/acme\/widgets\/src\/index\.ts/);
  assert.match(gate.notes[0], /recording has no workspace reader to verify cited repo file: repos\/acme\/widgets\/README\.md/);
  assert.match(gate.notes[0], /recording has no workspace reader to verify cited repo file: repos\/acme\/widgets\/src\/helper\.ts/);

  // Exported session file capture (no local workspace) also succeeds instead of crashing.
  const dir = await tempDir('quack-export-');
  const exportFile = join(dir, 'export.json');
  await writeFile(exportFile, JSON.stringify({
    session: { key: 'research:exported', agent: 'researcher', title: 'Repo export' },
    transcript: [],
    artifacts: [{ kind: 'research.report', version: 1, hash: 'h', content: md, sealedAt: 1000, verdict: null }],
    docs: {},
  }), 'utf8');
  const blobs = openBlobStore(join(dir, 'blobs'));
  const captured = await captureCase(
    { datasetId: 'ds-export', track: 'judge', exportFile, artifactKind: 'research.report' },
    { distributorUrl: 'http://unused', fetch, adapters: manifest.evalAdapters!, blobs, now: () => new Date(COMMIT_1_SEC * 1000) },
  );
  const body = captured.body as JudgeCaseBody;
  assert.equal(body.versions.length, 1);
  assert.deepEqual(JSON.parse(blobs.get(body.versions[0].evidenceInputsBlob)!.toString('utf8')), inputs);

  // Web-only report with no workspace reader does not set noWorkspace.
  assert.deepEqual(await recordedVerifiedRepos({ docs: {}, artifacts: {} }, 'Only web [s1].'), { repos: [] });
});

test('liveVerifiedRepos enforces symlink containment, rejects directories and binary files, and accepts empty and large text files', async () => {
  const workspace = await tempDir('quack-ws-');
  const outside = await tempDir('quack-outside-');
  await writeFile(join(outside, 'secret.txt'), 'TOP SECRET', 'utf8');
  await writeFile(join(workspace, 'ws-secret.txt'), 'WORKSPACE SECRET', 'utf8');

  const repoDir = join(workspace, 'repos/acme/widgets');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, '.git'), { recursive: true });
  await writeFile(join(repoDir, '.git/config'), '[core]\n', 'utf8');
  await writeFile(join(repoDir, 'README.md'), 'Hello widgets\n', 'utf8');
  await writeFile(join(repoDir, 'empty.txt'), '', 'utf8');
  await writeFile(join(repoDir, 'binary.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  await writeFile(join(repoDir, 'large.txt'), 'a'.repeat(100_000), 'utf8');
  await symlink(join(outside, 'secret.txt'), join(repoDir, 'escape-out.txt'));
  await symlink(join(workspace, 'ws-secret.txt'), join(repoDir, 'escape-ws.txt'));
  await symlink(join(repoDir, '.git/config'), join(repoDir, 'escape-git.txt'));
  await symlink(join(repoDir, 'README.md'), join(repoDir, 'alias.md'));
  await symlink(outside, join(workspace, 'repos/acme/linked-repo'));

  const env = new NodeExecutionEnv({ cwd: workspace });
  const api = { env } as unknown as ToolExecutionApi;
  const md = [
    '## Summary',
    '[repo:acme/widgets/README.md]',
    '[repo:acme/widgets/empty.txt]',
    '[repo:acme/widgets/alias.md]',
    '[repo:acme/widgets/large.txt]',
    '[repo:acme/widgets/src]',
    '[repo:acme/widgets/binary.bin]',
    '[repo:acme/widgets/escape-out.txt]',
    '[repo:acme/widgets/escape-ws.txt]',
    '[repo:acme/widgets/escape-git.txt]',
    '[repo:acme/linked-repo/secret.txt]',
  ].join('\n');

  const got = await liveVerifiedRepos(api, md, BACKGROUND_CONTEXT);
  assert.deepEqual(got, [
    { id: 'repo:acme/widgets/README.md', path: 'repos/acme/widgets/README.md' },
    { id: 'repo:acme/widgets/empty.txt', path: 'repos/acme/widgets/empty.txt' },
    { id: 'repo:acme/widgets/alias.md', path: 'repos/acme/widgets/alias.md' },
    { id: 'repo:acme/widgets/large.txt', path: 'repos/acme/widgets/large.txt' },
  ]);
});

const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' });

function judgeFaux() {
  const faux = fauxProvider({ provider: 'judge', models: [{ id: 'j' }] });
  faux.setResponses(Array.from({ length: 100 }, () => () => fauxAssistantMessage(JSON.stringify({ choice: 'no', confidence: 1, reason: 'ok' }))));
  return faux;
}

async function runSession(steps: FauxResponseStep[], inputs?: ReturnType<typeof reportInputs>) {
  let clockSec = SESSION_START_SEC;
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses(steps);
  const models = buildModels(parseDeployment({ defaultModel: 'unused/m', providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } } } }));
  models.setProvider(faux.provider);
  models.setProvider(judgeFaux().provider);
  const m = faux.getModel();
  const dir = await tempDir('quack-repo-session-');
  const judge = await judgeManifest.session!({ judgeModel: { provider: 'judge', modelId: 'j' } }, {}, []);
  const session = await openSession({
    dir,
    models,
    now: () => new Date((clockSec += 10) * 1000),
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...judge, ...researchSessionExtensions({}, { inputs })] },
  });
  const done = await session.submit('How does acme/widgets validate inputs?', 'r-repo-1', true);
  return { done, session, dir };
}

test('a researcher shallow-clones a repo via bash, fails on a fabricated path, passes on verified repo citations, and replays identically offline', async () => {
  const origin = await makeOriginRepo({
    'README.md': '# Widgets\nStrict validation is enabled by default.\n',
    'src/index.ts': 'export function makeWidget(name: string) {\n  if (!name) throw new Error("empty");\n  return { name };\n}\n',
    'src/helper.ts': 'export const DEFAULT_STRICT = true;\n',
  }, COMMIT_1_SEC);
  const live: Inputs[] = [];
  const builder = reportInputs();
  const tapped: typeof builder = async (...a) => { const got = await builder(...a); live.push(got); return got; };

  const badReport = [
    '## Summary',
    'Widgets throw on empty names [repo:acme/widgets/src/ghost.ts].',
    '',
    '## Assumptions',
    'Inspected local shallow clone.',
    '',
    '## Findings',
    '- Empty names throw an error [repo:acme/widgets/src/ghost.ts].',
  ].join('\n');

  const goodReport = [
    '## Summary',
    'Widgets reject empty names and enable strict validation by default [repo:acme/widgets/src/index.ts#L1-L4].',
    '',
    '## Assumptions',
    'Inspected `acme/widgets` at `main`.',
    '',
    '## Findings',
    '- `makeWidget` throws on an empty name [repo:acme/widgets/src/index.ts:1-4].',
    '- Strict validation is documented as default in [README.md](repos/acme/widgets/README.md).',
    '- `DEFAULT_STRICT` is set to `true` in [helper.ts](https://github.com/acme/widgets/blob/main/src/helper.ts#L1).',
  ].join('\n');

  const { done, session, dir } = await runSession([
    call('bash', { command: `GIT_COMMITTER_DATE="${COMMIT_1_SEC} +0000" git clone --depth 1 "file://${origin}" repos/acme/widgets` }),
    call('write', { path: 'artifacts/report.md', content: badReport }),
    call('submit_report', {}),
    call('write', { path: 'artifacts/report.md', content: goodReport }),
    call('submit_report', {}),
    fauxAssistantMessage('Widgets reject empty names and default to strict mode.'),
  ], tapped);

  assert.equal(done.status === 'done' && done.answer, 'Widgets reject empty names and default to strict mode.');
  const kinds = (await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT))!.kinds['research.report'];
  assert.deepEqual(kinds.versions.map((v) => (v.verdict as { passed: boolean }).passed), [false, true]);
  await session.close();

  // Live judge inputs carry only report and log, with verified repo paths on v2 and none on v1.
  assert.equal(live.length, 2);
  assert.deepEqual(Object.keys(live[0]), ['report', 'log']);
  assert.deepEqual(Object.keys(live[1]), ['report', 'log']);
  assert.equal(JSON.parse(live[0].log).repos, undefined);
  assert.deepEqual(JSON.parse(live[1].log).repos, [
    { id: 'repo:acme/widgets/src/index.ts', path: 'repos/acme/widgets/src/index.ts' },
    { id: 'repo:acme/widgets/README.md', path: 'repos/acme/widgets/README.md' },
    { id: 'repo:acme/widgets/src/helper.ts', path: 'repos/acme/widgets/src/helper.ts' },
  ]);

  // Offline replay via readSession + asJudged + evalAdapter rebuilds byte-identical inputs.
  const record = await readSession(dir);
  const versions = record.artifacts['research.report'];
  const adapter = manifest.evalAdapters![0].judge!;
  const replayed = await Promise.all(versions.map((v) => adapter.inputs!(asJudged(record, 'research.report', v.version), v.content)));
  assert.deepEqual(replayed, live);

  // Also works when recordedReportInputs is called directly on the readSession record.
  assert.deepEqual(await recordedReportInputs(record, versions[1].content), live[1]);

  // Eval capture (judge track) captures both versions cleanly from sessionDir.
  const laterSec = Math.floor(versions[1].sealedAt / 1000) + 60;
  const blobDir = await tempDir('quack-blobs-');
  const blobs = openBlobStore(blobDir);
  const captured = await captureCase(
    { datasetId: 'ds-repo', track: 'judge', sessionDir: dir, artifactKind: 'research.report' },
    { distributorUrl: 'http://unused', fetch, adapters: manifest.evalAdapters!, blobs, now: () => new Date(laterSec * 1000) },
  );
  const body = captured.body as JudgeCaseBody;
  assert.equal(body.versions.length, 2);
  const capturedInputs = JSON.parse(blobs.get(body.versions[1].evidenceInputsBlob)!.toString('utf8')) as Inputs;
  assert.deepEqual(capturedInputs, live[1]);

  // Even if a later commit (at laterSec > sealedAt) deletes src/helper.ts on disk, asJudged reads the commit from sealedAt.
  const cloneDir = join(dir, 'workspace/repos/acme/widgets');
  git(cloneDir, ['rm', '-q', 'src/helper.ts'], laterSec);
  git(cloneDir, ['commit', '-qm', 'remove helper'], laterSec);
  const afterDelete = await adapter.inputs!(asJudged(await readSession(dir), 'research.report', versions[1].version), versions[1].content);
  assert.deepEqual(afterDelete, live[1]);
});
