import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { lintOpenApi, type ContractSpec } from '../src/index.ts';
import { scheduleDocument } from './fixtures.ts';

type Obj = Record<string, unknown>;
type Doc = {
  openapi: string;
  paths: Record<string, Record<string, Obj>>;
  webhooks?: Record<string, Record<string, Obj>>;
  components: {
    schemas: Record<string, Obj>;
    responses?: Record<string, Obj>;
    headers?: Record<string, Obj>;
    parameters?: Record<string, Obj>;
    requestBodies?: Record<string, Obj>;
  };
};

const mutated = (change: (doc: Doc) => void): Doc => {
  const doc = structuredClone(scheduleDocument()) as unknown as Doc;
  change(doc);
  return doc;
};
const route = (doc: Doc) => doc.paths['/apps/sleeper/schedule'].get;
const responses = (doc: Doc) => route(doc).responses as Record<string, Obj>;
const byCode = async (doc: unknown, code: string) => (await lintOpenApi(doc)).filter((f) => f.code === code);

const NEW_RULES = new Set([
  'quack-oas31-no-nullable',
  'quack-nullable-enum-includes-null',
  'quack-allof-additional-properties',
  'quack-response-header-wire-names',
]);

test('checked-in OpenAPI fixtures have zero false positives from the OAS 3.1 author lint rules', async () => {
  const lifecycle = JSON.parse(readFileSync(new URL('fixtures-specs/lifecycle-channel-v1.json', import.meta.url), 'utf8')) as ContractSpec;
  const sealed = JSON.parse(readFileSync(new URL('fixtures-specs/contract-spec-v7.json', import.meta.url), 'utf8')) as ContractSpec;
  assert.deepEqual(await lintOpenApi(scheduleDocument()), []);
  assert.deepEqual(await lintOpenApi(lifecycle.document), []);
  const examples = (sealed.document as { examples: ContractSpec[] }).examples.filter((e) => e.kind === 'rest');
  for (const ex of examples) {
    const hits = (await lintOpenApi(ex.document)).filter((f) => NEW_RULES.has(f.code));
    assert.deepEqual(hits, [], ex.title);
  }
});

test('quack-oas31-no-nullable flags boolean nullable keywords in 3.1 schemas across OpenAPI locations', async () => {
  const doc = mutated((d) => {
    const problem = d.components.schemas.Problem as { properties: Record<string, Obj> };
    problem.properties.detail.nullable = true;
    problem.properties.title.nullable = false;
    route(d).parameters = [{ name: 'cursor', in: 'query', schema: { type: 'string', nullable: true } }];
    d.components.headers = { XTrace: { description: 'trace', schema: { type: 'string', nullable: true } } };
    d.webhooks = {
      jobDone: {
        post: {
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { note: { type: 'string', nullable: true } } } } } },
          responses: { 200: { description: 'ok' } },
        },
      },
    };
  });
  const found = await byCode(doc, 'quack-oas31-no-nullable');
  assert.deepEqual(found.map((f) => f.path).sort(), [
    '/components/headers/XTrace/schema/nullable',
    '/components/schemas/Problem/properties/detail/nullable',
    '/components/schemas/Problem/properties/title/nullable',
    '/paths/~1apps~1sleeper~1schedule/get/parameters/0/schema/nullable',
    '/webhooks/jobDone/post/requestBody/content/application~1json/schema/properties/note/nullable',
  ]);
});

test('quack-oas31-no-nullable ignores properties named "nullable", example data, valid 3.1 nullability, and 3.0 docs', async () => {
  const clean = mutated((d) => {
    d.components.schemas.FieldMeta = {
      type: 'object',
      properties: {
        nullable: { type: 'boolean', description: 'Whether the column accepts SQL NULL.' },
        kind: { type: ['string', 'null'] },
        alt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
      example: { nullable: true, kind: null },
      default: { nullable: false },
    };
    d.components.schemas.BoolSubschema = { type: 'object', properties: { nullable: true } };
  });
  assert.deepEqual(await lintOpenApi(clean), []);

  const oas30 = mutated((d) => {
    d.openapi = '3.0.3';
    (d.components.schemas.Problem as { properties: Record<string, Obj> }).properties.detail.nullable = true;
  });
  assert.deepEqual(await byCode(oas30, 'quack-oas31-no-nullable'), []);
  assert.ok((await byCode(oas30, 'quack-openapi-31')).length > 0);
});

test('quack-nullable-enum-includes-null flags nullable type arrays whose enum omits JSON null', async () => {
  const bad = mutated((d) => {
    const problem = d.components.schemas.Problem as { properties: Record<string, Obj> };
    problem.properties.state = { type: ['string', 'null'], enum: ['open', 'closed'] };
    problem.properties.stringNull = { type: ['string', 'null'], enum: ['open', 'null'] };
    problem.properties.onlyNull = { type: 'null', enum: ['none'] };
    route(d).parameters = [{ name: 'filter', in: 'query', schema: { type: ['string', 'null'], enum: ['active'] } }];
  });
  const found = await byCode(bad, 'quack-nullable-enum-includes-null');
  assert.deepEqual(found.map((f) => f.path).sort(), [
    '/components/schemas/Problem/properties/onlyNull/enum',
    '/components/schemas/Problem/properties/state/enum',
    '/components/schemas/Problem/properties/stringNull/enum',
    '/paths/~1apps~1sleeper~1schedule/get/parameters/0/schema/enum',
  ]);

  const clean = mutated((d) => {
    const problem = d.components.schemas.Problem as { properties: Record<string, Obj> };
    problem.properties.state = { type: ['string', 'null'], enum: ['open', 'closed', null] };
    problem.properties.onlyNullValid = { type: 'null', enum: [null] };
    problem.properties.nonNullable = { type: 'string', enum: ['open', 'closed'] };
    problem.properties.multiNonNull = { type: ['string', 'integer'], enum: ['open', 1] };
    problem.properties.noEnum = { type: ['string', 'null'] };
  });
  assert.deepEqual(await lintOpenApi(clean), []);
});

test('quack-allof-additional-properties flags allOf combined with additionalProperties: false when branch properties are uncovered', async () => {
  const bad = mutated((d) => {
    d.components.schemas.RefOnly = {
      allOf: [{ $ref: '#/components/schemas/Problem' }],
      additionalProperties: false,
    };
    d.components.schemas.RefPlusSibling = {
      allOf: [{ $ref: '#/components/schemas/Problem' }],
      properties: { extra: { type: 'string' } },
      additionalProperties: false,
    };
    d.components.schemas.InlineAllOf = {
      allOf: [
        { type: 'object', properties: { a: { type: 'string' } } },
        { type: 'object', properties: { b: { type: 'integer' } } },
      ],
      additionalProperties: false,
    };
    d.components.schemas.Mid = { allOf: [{ $ref: '#/components/schemas/Problem' }], properties: { code: { type: 'string' } } };
    d.components.schemas.Transitive = { allOf: [{ $ref: '#/components/schemas/Mid' }], additionalProperties: false };
    d.components.schemas.RequiredOnly = { allOf: [{ type: 'object', required: ['secret'] }], additionalProperties: false };
    d.components.schemas.Cyclic = { allOf: [{ $ref: '#/components/schemas/Cyclic' }, { $ref: '#/components/schemas/Problem' }], additionalProperties: false };
    const THEN = 'then' as const;
    d.components.schemas.ConditionalThen = {
      type: 'object',
      properties: { kind: { type: 'string' } },
      allOf: [{ if: { properties: { kind: { const: 'a' } } }, [THEN]: { properties: { extraA: { type: 'string' } } } }],
      additionalProperties: false,
    };
    d.components.schemas.ConditionalElse = {
      type: 'object',
      properties: { kind: { type: 'string' } },
      allOf: [{ if: { properties: { kind: { const: 'a' } } }, else: { required: ['fallback'] } }],
      additionalProperties: false,
    };
    d.components.schemas['My Base/1'] = { type: 'object', properties: { encodedProp: { type: 'string' } } };
    d.components.schemas.EncodedRef = { allOf: [{ $ref: '#/components/schemas/My%20Base~11' }], additionalProperties: false };
    d.components.schemas.MalformedRef = { allOf: [{ $ref: '#/components/schemas/Bad%ZZ' }], additionalProperties: false };
  });
  const found = await byCode(bad, 'quack-allof-additional-properties');
  assert.deepEqual(found.map((f) => f.path).sort(), [
    '/components/schemas/ConditionalElse/additionalProperties',
    '/components/schemas/ConditionalThen/additionalProperties',
    '/components/schemas/Cyclic/additionalProperties',
    '/components/schemas/EncodedRef/additionalProperties',
    '/components/schemas/InlineAllOf/additionalProperties',
    '/components/schemas/RefOnly/additionalProperties',
    '/components/schemas/RefPlusSibling/additionalProperties',
    '/components/schemas/RequiredOnly/additionalProperties',
    '/components/schemas/Transitive/additionalProperties',
  ]);

  const oas30 = mutated((d) => {
    d.openapi = '3.0.3';
    d.components.schemas.RefOnly = {
      allOf: [{ $ref: '#/components/schemas/Problem' }],
      additionalProperties: false,
    };
  });
  assert.deepEqual(await byCode(oas30, 'quack-allof-additional-properties'), []);
});

test('quack-allof-additional-properties allows unevaluatedProperties, re-declared properties, patternProperties, and constraint-only allOf', async () => {
  const THEN = 'then' as const;
  const clean = mutated((d) => {
    d.components.schemas.Unevaluated = {
      allOf: [{ $ref: '#/components/schemas/Problem' }],
      properties: { extra: { type: 'string' } },
      unevaluatedProperties: false,
    };
    d.components.schemas.Redeclared = {
      allOf: [{ $ref: '#/components/schemas/Problem' }],
      properties: { title: true, detail: true, extra: { type: 'string' } },
      additionalProperties: false,
    };
    d.components.schemas.PatternCovered = {
      allOf: [{ type: 'object', properties: { 'x-a': { type: 'string' } } }],
      patternProperties: { '^x-': { type: 'string' } },
      additionalProperties: false,
    };
    d.components.schemas.ConditionalOnly = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      allOf: [{ if: { required: ['a'] }, [THEN]: { required: ['b'] } }],
      additionalProperties: false,
    };
  });
  assert.deepEqual(await lintOpenApi(clean), []);
});

test('quack-response-header-wire-names flags PascalCase response header keys and allows standard HTTP wire names and component header ids', async () => {
  const headerObj = { description: 'header', schema: { type: 'string' } };
  const bad = mutated((d) => {
    d.components.headers = { CacheControlNoStore: headerObj };
    responses(d)['200'].headers = {
      CacheControlNoStore: { $ref: '#/components/headers/CacheControlNoStore' },
      RateLimitRemaining: headerObj,
      RequestIdHeader: headerObj,
    };
    d.components.responses = {
      Accepted: {
        description: 'accepted',
        headers: { IdempotencyReplayed: headerObj, RetryAfter: headerObj },
      },
    };
  });
  const found = await byCode(bad, 'quack-response-header-wire-names');
  assert.deepEqual(found.map((f) => f.path).sort(), [
    '/components/responses/Accepted/headers/IdempotencyReplayed',
    '/components/responses/Accepted/headers/RetryAfter',
    '/paths/~1apps~1sleeper~1schedule/get/responses/200/headers/CacheControlNoStore',
    '/paths/~1apps~1sleeper~1schedule/get/responses/200/headers/RateLimitRemaining',
    '/paths/~1apps~1sleeper~1schedule/get/responses/200/headers/RequestIdHeader',
  ]);

  const clean = mutated((d) => {
    d.components.headers = { CacheControlNoStore: headerObj, IdempotencyReplayed: headerObj };
    responses(d)['200'].headers = {
      'Cache-Control': { $ref: '#/components/headers/CacheControlNoStore' },
      'Idempotency-Replayed': { $ref: '#/components/headers/IdempotencyReplayed' },
      Location: headerObj,
      ETag: headerObj,
      Date: headerObj,
      Vary: headerObj,
      Allow: headerObj,
      Link: headerObj,
      Server: headerObj,
      Age: headerObj,
      Expires: headerObj,
      Warning: headerObj,
      'Retry-After': headerObj,
      'X-Request-Id': headerObj,
      Deprecation: headerObj,
      Sunset: headerObj,
    };
  });
  assert.deepEqual(await lintOpenApi(clean), []);
});
