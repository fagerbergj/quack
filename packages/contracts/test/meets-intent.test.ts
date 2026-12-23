import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Unit } from '@quack/judge';
import { contractDeclaration, contractRubric, type ContractSpec } from '../src/index.ts';
import { scheduleSpecV1 } from './fixtures.ts';
import { builtOf, judged } from './judging.ts';

const spec = () => scheduleSpecV1({ versioning: 'request', time: 'request' });
const OP = 'GET /apps/sleeper/schedule';
type Shown = { part: string; text: unknown };
const evidenceOf = (u: Unit) => u.state.evidence as unknown as Shown[];
const unit = (units: Unit[], id: string) => units.find((u) => u.id === id)!;

// The schedule spec with five components no guarantee is about, so the cut has parts to leave out.
function withComponents(): ContractSpec {
  const s = spec();
  const schemas = (s.document as { components: { schemas: Record<string, unknown> } }).components.schemas;
  for (const n of ['Avatar', 'Badge', 'Colour', 'Dimension', 'Emblem']) schemas[n] = { type: 'object', description: `A ${n.toLowerCase()} for a profile card`, properties: { label: { type: 'string' } } };
  s.intent.guarantees.push({ id: 'errors.shape', text: 'Every error body is a Problem with a title and a detail' });
  return s;
}

test('each guarantee is one item, its evidence the parts it names or shares terms with, not the unrelated ones', async () => {
  const { evidence } = await builtOf(withComponents());
  const shape = unit(evidence.guarantee, 'guarantee errors.shape');
  assert.equal(shape.state.guarantee, 'Every error body is a Problem with a title and a detail');
  const parts = evidenceOf(shape).map((e) => e.part);
  assert.ok(parts.includes('/components/schemas/Problem'), parts.join(', '));
  assert.ok(!parts.some((id) => /Avatar|Badge|Colour|Dimension|Emblem/.test(id)), parts.join(', '));
  assert.ok(parts.length <= 5, 'the four best parts and the root');
  assert.equal(shape.shared, undefined, 'nothing is packed: each promise is its own judge-model question');
});

test('a decided choice is evidence, the root always is (without its examples), and the most relevant part comes first', async () => {
  const s = withComponents();
  (s.document as Record<string, unknown>).examples = [{ big: 'an example makes nothing hold' }];
  s.intent.guarantees.push(
    { id: 'iso-times', text: 'Run times are ISO 8601 date-times' },
    { id: 'cards', text: 'Avatar, Badge, Colour and Dimension describe a profile card' },
    { id: 'live-week', text: 'The live NFL week and the next run of each scheduled job come back soonest first' },
  );
  const { evidence } = await builtOf(s);
  const shown = (id: string) => evidenceOf(unit(evidence.guarantee, `guarantee ${id}`));
  assert.deepEqual(shown('iso-times').find((e) => e.part === 'choice time-format')?.text, { decision: 'Run times are ISO 8601 date-times.', why: ['You decide (the suggested ISO 8601 string stands)', 'The service already returns the next run as the schedules service gives it.'] });
  const cards = shown('cards');
  assert.deepEqual(cards.slice(0, 4).map((e) => e.part).sort(), ['/components/schemas/Avatar', '/components/schemas/Badge', '/components/schemas/Colour', '/components/schemas/Dimension']);
  assert.equal(cards.at(-1)!.part, '(rest of the document)');
  assert.ok(!JSON.stringify(cards.at(-1)!.text).includes('an example makes nothing hold'));
  assert.equal(shown('live-week')[0].part, OP);
});

test('the judge model answers every promise and nothing reaches the decision model; a failing one carries its reason', async (t) => {
  const s = spec();
  const failed = await judged(t, s, ['meets_intent'], () => 'yes', { choice: 'no', reason: 'Nothing here marks the schedule read-only.' });
  const check = failed.check('meets_intent');
  assert.equal(check.met, 0);
  assert.match(check.notes[0], /^guarantee (read-only|errors\.problem-json): Nothing here marks the schedule read-only\.$/);
  assert.deepEqual([failed.requests.length, check.resolvers.clef], [0, undefined]);
  const held = (await judged(t, s, ['meets_intent'], () => 'no', { choice: 'yes', reason: 'GET is the only method.' })).check('meets_intent');
  assert.deepEqual([held.met, held.units, held.resolvers], [1, 2, { j: 2 }]);
  assert.equal(contractDeclaration.checks.meets_intent.question.type, 'bool');
  assert.match(contractDeclaration.checks.meets_intent.question.instructions, /field, type, operation, header, status code or schema rule it defines, or a behaviour its own text states\?$/);
});

test('a grandfathered string guarantee keeps its key when another is inserted, and one over the fact limit is split by sentence', async () => {
  const keys = async (guarantees: string[]) => {
    const s = spec();
    s.intent.guarantees = guarantees;
    return (await builtOf(s)).evidence.guarantee.map((u) => u.id);
  };
  const before = await keys(['Read-only', 'Errors say why in problem+json']);
  const after = await keys(['Covers a week with no runs', 'Read-only', 'Errors say why in problem+json']);
  assert.deepEqual(after.slice(1), before);
  assert.match(before[0], /^guarantee Read-only #[0-9a-f]{6}$/);
  const long = 'The schedule lists every job the league runs this week, soonest first, with its next run time. A week with no runs is an empty list, not an error, and the week number is still given. Errors say why in problem+json.';
  assert.equal((await keys([long])).length, 3);
});

test('meets_intent is the one scored check and runs only on approve, so a spec passes only when it holds; the unproven checks are gone', () => {
  const checks = contractRubric.criteria.flatMap((c) => c.checks);
  const cut = ['contradicts_guide', 'delivers_purpose', 'adds_unasked', 'implements_non_goal', 'comments_answered'];
  assert.deepEqual(checks.filter((k) => cut.includes(k.id)).map((k) => k.id), []);
  assert.deepEqual(Object.keys(contractDeclaration.checks), ['meets_intent']);
  assert.deepEqual(checks.filter((k) => typeof k.weight === 'number').map((k) => [k.id, k.weight]), [['meets_intent', 1]]);
  assert.deepEqual(checks.filter((k) => k.when === 'approval').map((k) => k.id), ['meets_intent'], 'every other check is code, run at each seal');
  assert.deepEqual([contractRubric.version, contractRubric.threshold], [16, 1]);
});

test('with no guarantees, meets_intent has no items and counts toward neither side', async (t) => {
  const s = spec();
  s.intent.guarantees = [];
  const res = await judged(t, s, ['meets_intent'], () => 'no', { choice: 'yes', reason: 'Shown in GET.' });
  assert.deepEqual([res.check('meets_intent').met, res.check('meets_intent').units], [null, 0]);
});

test('evidence follows local OpenAPI $refs transitively (with cycle safety) and indexes operation ids/summaries', async () => {
  const s = spec();
  s.intent.guarantees = [{ id: 'lease.ownership', text: 'Renew and release require X-Lease-Token; a mismatch returns 403.' }];
  s.document = {
    openapi: '3.1.0',
    info: { title: 'Leases', version: '1.0.0' },
    security: [],
    paths: {
      '/v1/leases': {
        post: { operationId: 'acquireLease', summary: 'Acquire a lease', responses: { '201': { description: 'Acquired', content: { 'application/json': { schema: { $ref: '#/components/schemas/Lease' } } } } } },
      },
      '/v1/leases/{lease_id}/renew': {
        post: {
          operationId: 'renewLease',
          summary: 'Renew a lease',
          parameters: [{ $ref: '#/components/parameters/LeaseTokenHeader' }],
          responses: { '200': { description: 'Renewed', content: { 'application/json': { schema: { $ref: '#/components/schemas/Lease' } } } }, '403': { $ref: '#/components/responses/Forbidden' } },
        },
      },
      '/v1/leases/{lease_id}': {
        delete: {
          operationId: 'releaseLease',
          summary: 'Release a lease',
          parameters: [{ $ref: '#/components/parameters/LeaseTokenHeader' }],
          responses: { '204': { description: 'Released' }, '403': { $ref: '#/components/responses/Forbidden' } },
        },
      },
    },
    components: {
      parameters: { LeaseTokenHeader: { name: 'X-Lease-Token', in: 'header', required: true, schema: { type: 'string' } } },
      responses: { Forbidden: { description: 'Token mismatch', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } } } },
      schemas: {
        Lease: { type: 'object', properties: { id: { type: 'string' }, tree: { $ref: '#/components/schemas/Node' } } },
        Node: { type: 'object', properties: { child: { $ref: '#/components/schemas/Node' } } },
        Problem: { type: 'object', required: ['type', 'title', 'status', 'code'], properties: { type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, code: { type: 'string' } } },
      },
    },
  };
  const { evidence } = await builtOf(s);
  const parts = evidenceOf(unit(evidence.guarantee, 'guarantee lease.ownership')).map((e) => e.part);
  for (const expected of [
    'POST /v1/leases/{lease_id}/renew',
    'DELETE /v1/leases/{lease_id}',
    '/components/parameters/LeaseTokenHeader',
    '/components/responses/Forbidden',
    '/components/schemas/Problem',
    '/components/schemas/Node',
  ]) assert.ok(parts.includes(expected), `missing ${expected} in [${parts.join(', ')}]`);
  assert.equal(parts.filter((p) => p === '/components/schemas/Node').length, 1, 'cyclic $ref appears once');
});

test('evidence follows local JSON Schema $defs $refs transitively', async () => {
  const s: ContractSpec = {
    kind: 'json-schema',
    title: 'Config',
    version: 1,
    intent: { purpose: 'Config', audience: 'ops', consumers: ['cli'], nonGoals: [], guarantees: [{ id: 'items.status', text: 'Each item carries a valid Status enum.' }] },
    choices: [{ id: 'c1', pointer: '', decision: 'Use JSON Schema', why: [{ source: 'answer', text: 'yes', ref: 'q1' }] }],
    document: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { items: { type: 'array', items: { $ref: '#/$defs/Entry' } } },
      $defs: {
        Entry: { type: 'object', properties: { state: { $ref: '#/$defs/Status' } } },
        Status: { type: 'string', enum: ['active', 'paused'] },
      },
    },
  };
  const { evidence } = await builtOf(s);
  const parts = evidenceOf(unit(evidence.guarantee, 'guarantee items.status')).map((e) => e.part);
  assert.ok(parts.includes('/properties/items'), parts.join(', '));
  assert.ok(parts.includes('/$defs/Entry'), parts.join(', '));
  assert.ok(parts.includes('/$defs/Status'), parts.join(', '));
});

test('full 5-operation REST CRUD surface including PATCH stays in evidence without schemas or other resources crowding it out', async () => {
  const s = spec();
  s.intent.guarantees = [{ id: 'schedules.crud', text: 'Schedules support create, list, inspect, update, and delete via REST.' }];
  s.document = {
    openapi: '3.1.0',
    info: { title: 'Schedules', version: '1.0.0' },
    security: [],
    paths: {
      '/v1/schedules': {
        get: { operationId: 'listSchedules', summary: 'List schedules', responses: { '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/ScheduleListResponse' } } } } } },
        post: { operationId: 'createSchedule', summary: 'Create a schedule', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/ScheduleCreate' } } } }, responses: { '201': { description: 'Created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Schedule' } } } } } },
      },
      '/v1/schedules/{schedule_id}': {
        get: { operationId: 'getSchedule', summary: 'Inspect a schedule', responses: { '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/Schedule' } } } } } },
        patch: { operationId: 'updateSchedule', summary: 'Update a schedule', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/ScheduleUpdate' } } } }, responses: { '200': { description: 'Updated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Schedule' } } } } } },
        delete: { operationId: 'deleteSchedule', summary: 'Delete a schedule', responses: { '204': { description: 'Deleted' } } },
      },
      '/v1/runs': {
        get: { operationId: 'listRuns', summary: 'List runs', description: 'List runs filtered by schedule_id; supports inspect and create metadata via REST.', responses: { '200': { description: 'OK' } } },
      },
    },
    components: {
      schemas: {
        Schedule: { type: 'object', properties: { id: { type: 'string' } } },
        ScheduleCreate: { type: 'object', description: 'Create schedule payload', properties: { cron: { type: 'string' } } },
        ScheduleUpdate: { type: 'object', description: 'Update schedule payload', properties: { enabled: { type: 'boolean' } } },
        ScheduleListResponse: { type: 'object', properties: { data: { type: 'array', items: { $ref: '#/components/schemas/Schedule' } } } },
      },
    },
  };
  const { evidence } = await builtOf(s);
  const parts = evidenceOf(unit(evidence.guarantee, 'guarantee schedules.crud')).map((e) => e.part);
  for (const expected of [
    'GET /v1/schedules',
    'POST /v1/schedules',
    'GET /v1/schedules/{schedule_id}',
    'PATCH /v1/schedules/{schedule_id}',
    'DELETE /v1/schedules/{schedule_id}',
    '/components/schemas/ScheduleCreate',
    '/components/schemas/ScheduleUpdate',
    '/components/schemas/ScheduleListResponse',
    '/components/schemas/Schedule',
  ]) assert.ok(parts.includes(expected), `missing ${expected} in [${parts.join(', ')}]`);
});

test('meets_intent evaluates every guarantee in one pass and reports fractional score while still failing below 100%', async (t) => {
  const s = spec();
  const bothFail = await judged(t, s, ['meets_intent'], () => 'yes', { choice: 'no', reason: 'Missing mechanism.' });
  assert.equal(bothFail.check('meets_intent').notes.length, 2, 'reports every failing guarantee in one pass instead of stopping after the first');
  assert.equal(bothFail.check('meets_intent').met, 0);
  assert.equal(bothFail.verdict.passed, false);

  const halfPass = await judged(t, s, ['meets_intent'], () => 'yes', (i) => (i === 0 ? { choice: 'yes', reason: 'Holds.' } : { choice: 'no', reason: 'Missing.' }));
  assert.equal(halfPass.check('meets_intent').notes.length, 1);
  assert.equal(halfPass.check('meets_intent').met, 0.5);
  assert.equal(halfPass.verdict.score, 0.5);
  assert.equal(halfPass.verdict.passed, false, 'any failing guarantee still fails approval');
});
