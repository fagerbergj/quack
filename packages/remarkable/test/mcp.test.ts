import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpClient, inProcessFetch } from '@quack/sdk';
import { createRemarkableService, remarkableSessionExtensions } from '../src/index.ts';

test('remarkable service exposes /mcp for listing notebooks and queueing deterministic ingest batches', async () => {
  const submitted: string[] = [];
  const svc = createRemarkableService({
    dbPath: ':memory:',
    distributorUrl: 'http://dist.test',
    agent: 'remarkable-ingest',
    fetch: (async (input: RequestInfo | URL) => {
      submitted.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response(JSON.stringify({ status: 'done' }), { status: 200 });
    }) as unknown as typeof fetch,
    client: {
      tree: async () => [{ id: 'f-1', name: 'Work', version: 'v1', modified: '2026-12-11T00:00:00Z', folder: true, children: [{ id: 'doc-1', name: 'Standup', version: 'v1', modified: '2026-12-11T00:00:00Z', folder: false }] }],
      documents: async () => [{ id: 'doc-1', name: 'Standup', version: 'v1', modified: '2026-12-11T00:00:00Z' }],
      downloadPdf: async () => Buffer.from(''),
      downloadRmdoc: async () => Buffer.from(''),
    },
  });

  try {
    const appFetch = inProcessFetch((req, res) => svc.handle(req, res));
    const mcp = createMcpClient({ url: 'http://rm.test/mcp', fetch: appFetch });
    const listed = await mcp.listTools();
    assert.deepEqual(listed.map((t) => t.name), ['remarkable_list', 'remarkable_ingest']);
    assert.equal(listed[0]!.annotations?.readOnlyHint, true);
    assert.equal(listed[1]!.annotations?.destructiveHint, true);

    const [ext] = remarkableSessionExtensions({ endpoint: { url: 'http://rm.test', token: 'tok-rm' }, fetch: appFetch });
    const tools = ext!.tools ?? [];
    assert.ok(tools.every((t) => t.deferred === true));
    assert.match(tools.find((t) => t.name === 'remarkable_ingest')!.description, /Requires person approval/);
    assert.doesNotMatch(tools.find((t) => t.name === 'remarkable_list')!.description, /Requires person approval/);

    const tree = await tools.find((t) => t.name === 'remarkable_list')!.execute({} as never, {} as never, {} as never);
    assert.match(JSON.stringify(tree.output), /\[folder\] Work/);
    assert.match(JSON.stringify(tree.output), /Standup \| id=doc-1 \| state=new/);

    const queued = await mcp.callTool('remarkable_ingest', { ids: ['doc-1'], requestId: 'req-1' });
    assert.equal(queued.isError, false);
    assert.match(queued.text, /Queued reMarkable ingest batch/);
    await svc.settled();
    assert.equal(submitted.length, 1);
  } finally {
    await svc.stop();
  }
});
