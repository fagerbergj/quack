import { createRequire } from 'node:module';
import { isPlainObject } from '@quack/sdk';
import type { RuleDefinition, RulesetDefinition } from '@stoplight/spectral-core';
import type * as SpectralParsers from '@stoplight/spectral-parsers';

const require = createRequire(import.meta.url);
let cachedParsers: typeof SpectralParsers | undefined;

/** Lazy-loads Spectral's YAML/JSON parsers so importing @quack/contracts does not load Spectral eagerly. */
export function getSpectralParsers(): typeof SpectralParsers {
  return (cachedParsers ??= require('@stoplight/spectral-parsers') as typeof SpectralParsers);
}

// RFC 9110 registered codes; anything else has no agreed meaning to a caller.
const REGISTERED = '100|101|102|103|200|201|202|203|204|205|206|207|208|226|300|301|302|303|304|305|307|308|400|401|402|403|404|405|406|407|408|409|410|411|412|413|414|415|416|417|421|422|423|424|425|426|428|429|431|451|500|501|502|503|504|505|506|507|508|510|511';
const OPERATIONS = '$.paths[*][get,put,post,delete,patch,options,head]';

// Spectral rules and JSON Schema if/then use a "then" field that is data, not a Promise thenable.
const THEN = 'then' as const;
const rule = (description: string, given: string, check: RuleDefinition['then']): RuleDefinition => ({ description, severity: 'error', given, [THEN]: check });

type SpectralRuntime = {
  spectral: InstanceType<typeof import('@stoplight/spectral-core').Spectral>;
  Document: typeof import('@stoplight/spectral-core').Document;
  JsonParser: typeof SpectralParsers.Json;
};
let cachedSpectral: Promise<SpectralRuntime> | undefined;

// Lazy-loads Spectral and compiles the house ruleset once, keeping @quack/contracts cold imports fast.
function getSpectral(): Promise<SpectralRuntime> {
  if (!cachedSpectral) {
    cachedSpectral = (async () => {
      const [{ Spectral, Document }, { oas }, { truthy, pattern, undefined: absent, enumeration, schema }] = await Promise.all([
        import('@stoplight/spectral-core'),
        import('@stoplight/spectral-rulesets'),
        import('@stoplight/spectral-functions'),
      ]);
      const house: RulesetDefinition = {
        extends: [[oas as RulesetDefinition, 'recommended']],
        rules: {
          'quack-openapi-31': rule('The document is OpenAPI 3.1.x.', '$.openapi', { function: pattern, functionOptions: { match: '^3\\.1\\.' } }),
          'quack-self-contained': rule('References stay inside the document; a remote ref can change under the contract.', "$..['$ref']", { function: pattern, functionOptions: { match: '^#' } }),
          'quack-no-get-body': rule('GET, HEAD and DELETE carry no request body.', '$.paths[*][get,head,delete]', { field: 'requestBody', function: absent }),
          'quack-registered-status': rule('Responses use registered status codes.', '$.paths[*][*].responses', { field: '@key', function: pattern, functionOptions: { match: `^(default|[1-5]XX|${REGISTERED})$` } }),
          'quack-object-top-level': rule('A JSON response is an object, never a bare array, so fields can be added later.', `${OPERATIONS}.responses[?(@property.match(/^2/))].content['application/json'].schema.type`, { function: enumeration, functionOptions: { values: ['object'] } }),
          'quack-problem-errors': rule('Errors are RFC 9457 application/problem+json.', `${OPERATIONS}.responses[?(@property.match(/^[45]/))]`, { field: "content['application/problem+json']", function: truthy }),
          'quack-auth-recorded': rule('Auth is documented: a root security block (an empty list for a public API).', '$', { field: 'security', function: truthy }),
          'quack-deprecation-text': rule('A deprecated operation says where callers go instead.', OPERATIONS, { function: schema, functionOptions: { schema: { if: { required: ['deprecated'], properties: { deprecated: { const: true } } }, [THEN]: { required: ['description'] } } } }),
        },
      };
      const spectral = new Spectral();
      spectral.setRuleset(house);
      return { spectral, Document, JsonParser: getSpectralParsers().Json };
    })().catch((err) => { cachedSpectral = undefined; throw err; });
  }
  return cachedSpectral;
}

export type Finding = { code: string; message: string; path: string };

type Obj = Record<string, unknown>;
type WalkCtx = { doc: Obj; is31: boolean; out: Finding[] };

const isObj = isPlainObject;
const esc = (s: string) => s.replaceAll('~', '~0').replaceAll('/', '~1');
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'] as const;
const SCHEMA_MAPS = ['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas'] as const;
const SCHEMA_SINGLE = ['items', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'contentSchema'] as const;
const SCHEMA_LISTS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const;
const BRANCH_LISTS = ['allOf', 'anyOf', 'oneOf'] as const;
const BRANCH_SINGLE = [THEN, 'else'] as const;
// Matches multi-word PascalCase component identifiers while excluding single-word and uppercase-prefix HTTP headers like ETag.
const PASCAL_HEADER = /^[A-Z][a-z]+(?:[A-Z][a-z0-9]+)+$/;

function eachEntry(map: unknown, fn: (key: string, value: unknown) => void): void {
  if (!isObj(map)) return;
  for (const [k, v] of Object.entries(map)) fn(k, v);
}

function decodePointerSegment(part: string): string | undefined {
  try {
    return decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~');
  } catch {
    return undefined;
  }
}

function resolveLocalRef(doc: Obj, ref: string): Obj | undefined {
  if (!ref.startsWith('#/')) return undefined;
  let cur: unknown = doc;
  for (const part of ref.slice(2).split('/')) {
    if (!isObj(cur)) return undefined;
    const seg = decodePointerSegment(part);
    if (seg === undefined) return undefined;
    cur = cur[seg];
  }
  return isObj(cur) ? cur : undefined;
}

function collectBranchProps(node: unknown, doc: Obj, out: Set<string>, seen: Set<unknown>): void {
  if (!isObj(node) || seen.has(node)) return;
  seen.add(node);
  if (typeof node.$ref === 'string') collectBranchProps(resolveLocalRef(doc, node.$ref), doc, out, seen);
  eachEntry(node.properties, (k) => out.add(k));
  if (Array.isArray(node.required)) for (const k of node.required) if (typeof k === 'string') out.add(k);
  for (const key of BRANCH_SINGLE) collectBranchProps(node[key], doc, out, seen);
  for (const key of BRANCH_LISTS) {
    if (Array.isArray(node[key])) for (const sub of node[key]) collectBranchProps(sub, doc, out, seen);
  }
}

function compilePatterns(raw: unknown): RegExp[] {
  const out: RegExp[] = [];
  eachEntry(raw, (key) => {
    try { out.push(new RegExp(key)); } catch { /* ignore invalid patternProperties regex */ }
  });
  return out;
}

function uncoveredAllOfProps(s: Obj, doc: Obj): string[] {
  const fromBranches = new Set<string>();
  const seen = new Set<unknown>([s]);
  for (const branch of s.allOf as unknown[]) collectBranchProps(branch, doc, fromBranches, seen);
  const sibling = isObj(s.properties) ? s.properties : undefined;
  const patterns = compilePatterns(s.patternProperties);
  return [...fromBranches].filter((k) => !(sibling && Object.hasOwn(sibling, k)) && !patterns.some((re) => re.test(k)));
}

function checkSchema(s: Obj, at: string, ctx: WalkCtx): void {
  if (ctx.is31 && typeof s.nullable === 'boolean') {
    ctx.out.push({ code: 'quack-oas31-no-nullable', message: 'OpenAPI 3.1 removes the "nullable" keyword; use type: ["<type>", "null"] or oneOf with { type: "null" }.', path: `${at}/nullable` });
  }
  const allowsNull = s.type === 'null' || (Array.isArray(s.type) && s.type.includes('null'));
  if (allowsNull && Array.isArray(s.enum) && !s.enum.includes(null)) {
    ctx.out.push({ code: 'quack-nullable-enum-includes-null', message: 'Schema type includes "null" but enum does not include null; add null to enum so null values validate.', path: `${at}/enum` });
  }
  if (ctx.is31 && Array.isArray(s.allOf) && s.allOf.length > 0 && s.additionalProperties === false) {
    const uncovered = uncoveredAllOfProps(s, ctx.doc);
    if (uncovered.length > 0) {
      const sample = uncovered.length > 3 ? `${uncovered.slice(0, 3).join(', ')}, ...` : uncovered.join(', ');
      ctx.out.push({ code: 'quack-allof-additional-properties', message: `additionalProperties: false rejects properties from allOf (${sample}); use unevaluatedProperties: false instead.`, path: `${at}/additionalProperties` });
    }
  }
}

function walkSchema(node: unknown, at: string, ctx: WalkCtx): void {
  if (!isObj(node)) return;
  checkSchema(node, at, ctx);
  for (const k of SCHEMA_MAPS) eachEntry(node[k], (n, c) => walkSchema(c, `${at}/${k}/${esc(n)}`, ctx));
  for (const k of SCHEMA_SINGLE) walkSchema(node[k], `${at}/${k}`, ctx);
  for (const k of SCHEMA_LISTS) if (Array.isArray(node[k])) for (const [i, c] of node[k].entries()) walkSchema(c, `${at}/${k}/${i}`, ctx);
}

const walkContent = (container: unknown, at: string, ctx: WalkCtx) => {
  if (isObj(container)) eachEntry(container.content, (media, item) => { if (isObj(item)) walkSchema(item.schema, `${at}/content/${esc(media)}/schema`, ctx); });
};

const walkParamOrHeader = (item: unknown, at: string, ctx: WalkCtx) => {
  if (isObj(item)) { walkSchema(item.schema, `${at}/schema`, ctx); walkContent(item, at, ctx); }
};

function walkResponse(resp: unknown, at: string, ctx: WalkCtx): void {
  if (!isObj(resp)) return;
  walkContent(resp, at, ctx);
  eachEntry(resp.headers, (name, header) => {
    const headerAt = `${at}/headers/${esc(name)}`;
    if (PASCAL_HEADER.test(name)) ctx.out.push({ code: 'quack-response-header-wire-names', message: `Response header key "${name}" looks like a PascalCase component identifier; use the HTTP wire header name (e.g. Cache-Control).`, path: headerAt });
    walkParamOrHeader(header, headerAt, ctx);
  });
}

function walkOperation(op: unknown, at: string, ctx: WalkCtx): void {
  if (!isObj(op)) return;
  if (Array.isArray(op.parameters)) op.parameters.forEach((p, i) => walkParamOrHeader(p, `${at}/parameters/${i}`, ctx));
  walkContent(op.requestBody, `${at}/requestBody`, ctx);
  eachEntry(op.responses, (status, r) => walkResponse(r, `${at}/responses/${esc(status)}`, ctx));
  eachEntry(op.callbacks, (cb, map) => eachEntry(map, (expr, pi) => walkPathItem(pi, `${at}/callbacks/${esc(cb)}/${esc(expr)}`, ctx)));
}

function walkPathItem(item: unknown, at: string, ctx: WalkCtx): void {
  if (!isObj(item)) return;
  if (Array.isArray(item.parameters)) item.parameters.forEach((p, i) => walkParamOrHeader(p, `${at}/parameters/${i}`, ctx));
  for (const m of METHODS) walkOperation(item[m], `${at}/${m}`, ctx);
}

function walkComponents(comp: Obj, ctx: WalkCtx): void {
  eachEntry(comp.schemas, (n, s) => walkSchema(s, `/components/schemas/${esc(n)}`, ctx));
  eachEntry(comp.parameters, (n, p) => walkParamOrHeader(p, `/components/parameters/${esc(n)}`, ctx));
  eachEntry(comp.headers, (n, h) => walkParamOrHeader(h, `/components/headers/${esc(n)}`, ctx));
  eachEntry(comp.requestBodies, (n, rb) => walkContent(rb, `/components/requestBodies/${esc(n)}`, ctx));
  eachEntry(comp.responses, (n, r) => walkResponse(r, `/components/responses/${esc(n)}`, ctx));
  eachEntry(comp.pathItems, (n, pi) => walkPathItem(pi, `/components/pathItems/${esc(n)}`, ctx));
  eachEntry(comp.callbacks, (n, map) => eachEntry(map, (expr, pi) => walkPathItem(pi, `/components/callbacks/${esc(n)}/${esc(expr)}`, ctx)));
}

// Structural OAS 3.1 author checks that walk real schema and response-header slots without matching example data or property names.
function lintAuthorRules(document: unknown): Finding[] {
  if (!isObj(document)) return [];
  const ctx: WalkCtx = { doc: document, is31: typeof document.openapi === 'string' && document.openapi.startsWith('3.1.'), out: [] };
  eachEntry(document.paths, (p, pi) => walkPathItem(pi, `/paths/${esc(p)}`, ctx));
  eachEntry(document.webhooks, (w, pi) => walkPathItem(pi, `/webhooks/${esc(w)}`, ctx));
  if (isObj(document.components)) walkComponents(document.components, ctx);
  return ctx.out;
}

/** Spectral and OpenAPI 3.1 author lint findings at error severity for an OpenAPI document. */
export async function lintOpenApi(document: unknown): Promise<Finding[]> {
  const { spectral, Document, JsonParser } = await getSpectral();
  const results = await spectral.run(new Document(JSON.stringify(document), JsonParser));
  const spectralFindings = results.filter((r) => r.severity === 0).map((r) => ({ code: String(r.code), message: r.message, path: `/${r.path.join('/')}` }));
  return [...spectralFindings, ...lintAuthorRules(document)];
}
