/** Who made a decision: a person the reverse proxy authenticated, a caller on the tailnet, which is trusted at its perimeter, the
 * approval.approving checks, or auto-permissions mode's decision model. */
export type Principal = { kind: 'person'; name: string } | { kind: 'tailnet' } | { kind: 'checks' } | { kind: 'auto' };

/** The name a decision is shown and indexed under; a row recorded before principals were typed holds that name as a bare string. */
export const principalName = (by: Principal | string): string =>
  typeof by === 'string' ? by : by.kind === 'person' ? by.name : by.kind === 'checks' ? 'the checks' : by.kind === 'auto' ? 'auto-permissions' : 'tailnet';
