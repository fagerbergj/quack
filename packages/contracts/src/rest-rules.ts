import { Spectral, Document, type RuleDefinition, type RulesetDefinition } from '@stoplight/spectral-core';
import Parsers from '@stoplight/spectral-parsers';
import { oas } from '@stoplight/spectral-rulesets';
import { truthy, pattern, undefined as absent, enumeration, schema } from '@stoplight/spectral-functions';

// RFC 9110 registered codes; anything else has no agreed meaning to a caller.
const REGISTERED = '100|101|102|103|200|201|202|203|204|205|206|207|208|226|300|301|302|303|304|305|307|308|400|401|402|403|404|405|406|407|408|409|410|411|412|413|414|415|416|417|421|422|423|424|425|426|428|429|431|451|500|501|502|503|504|505|506|507|508|510|511';
const OPERATIONS = '$.paths[*][get,put,post,delete,patch,options,head]';

// Spectral rules and JSON Schema if/then use a "then" field that is data, not a Promise thenable.
const THEN = 'then' as const;
const rule = (description: string, given: string, check: RuleDefinition['then']): RuleDefinition => ({ description, severity: 'error', given, [THEN]: check });

// The adjudicated checks of the REST guide as Spectral rules, on top of the maintained oas ruleset.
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

export type Finding = { code: string; message: string; path: string };

/** Spectral findings at error severity for an OpenAPI document. */
export async function lintOpenApi(document: unknown): Promise<Finding[]> {
  const spectral = new Spectral();
  spectral.setRuleset(house);
  const results = await spectral.run(new Document(JSON.stringify(document), Parsers.Json));
  return results.filter((r) => r.severity === 0).map((r) => ({ code: String(r.code), message: r.message, path: `/${r.path.join('/')}` }));
}
