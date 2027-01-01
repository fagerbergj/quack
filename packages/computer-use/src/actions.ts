import { badRequest, isPlainObject } from '@quack/sdk';
import { assertAllowedAndroidTarget, assertAllowedTargetUrl, type ComputerUrlPolicy } from './policy.ts';
import type { ComputerAction, ComputerDriverKind, ComputerMouseButton } from './types.ts';

export const MAX_ACTIONS_PER_CALL = 20;

const MOUSE_BUTTONS = new Set<ComputerMouseButton>(['left', 'right', 'middle']);
const MAX_WAIT_MS = 30_000;
const MAX_HOLD_MS = 15_000;
const MAX_DRAG_STEPS = 100;
const MAX_TEXT_LEN = 2_000;

function reqFiniteNumber(rec: Record<string, unknown>, key: string, ctx: string, min = -100_000, max = 100_000): number {
  const val = rec[key];
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
    throw badRequest(`${ctx}.${key} must be a finite number between ${min} and ${max}`);
  }
  return val;
}

function optFiniteNumber(rec: Record<string, unknown>, key: string, ctx: string, min = -100_000, max = 100_000): number | undefined {
  if (rec[key] === undefined) return undefined;
  return reqFiniteNumber(rec, key, ctx, min, max);
}

function optMouseButton(rec: Record<string, unknown>, ctx: string): ComputerMouseButton | undefined {
  if (rec.button === undefined) return undefined;
  if (typeof rec.button !== 'string' || !MOUSE_BUTTONS.has(rec.button as ComputerMouseButton)) {
    throw badRequest(`${ctx}.button must be left, right, or middle`);
  }
  return rec.button as ComputerMouseButton;
}

function reqNonEmptyString(rec: Record<string, unknown>, key: string, ctx: string, maxLen = 500): string {
  const val = rec[key];
  if (typeof val !== 'string' || !val.trim() || val.length > maxLen) {
    throw badRequest(`${ctx}.${key} must be a non-empty string`);
  }
  return val;
}

function parsePointerAction(type: string, rec: Record<string, unknown>, ctx: string): ComputerAction | undefined {
  if (type === 'click' || type === 'pointer_down') {
    const button = optMouseButton(rec, ctx);
    return { type, x: reqFiniteNumber(rec, 'x', ctx, 0), y: reqFiniteNumber(rec, 'y', ctx, 0), ...(button && { button }) };
  }
  if (type === 'double_click' || type === 'right_click' || type === 'move') {
    return { type, x: reqFiniteNumber(rec, 'x', ctx, 0), y: reqFiniteNumber(rec, 'y', ctx, 0) };
  }
  if (type === 'pointer_up') {
    const x = optFiniteNumber(rec, 'x', ctx, 0);
    const y = optFiniteNumber(rec, 'y', ctx, 0);
    const button = optMouseButton(rec, ctx);
    return { type, ...(x !== undefined && { x }), ...(y !== undefined && { y }), ...(button && { button }) };
  }
  if (type === 'drag') {
    const steps = optFiniteNumber(rec, 'steps', ctx, 1, MAX_DRAG_STEPS);
    const durationMs = optFiniteNumber(rec, 'durationMs', ctx, 0, MAX_HOLD_MS);
    return {
      type,
      fromX: reqFiniteNumber(rec, 'fromX', ctx, 0),
      fromY: reqFiniteNumber(rec, 'fromY', ctx, 0),
      toX: reqFiniteNumber(rec, 'toX', ctx, 0),
      toY: reqFiniteNumber(rec, 'toY', ctx, 0),
      ...(steps !== undefined && { steps: Math.round(steps) }),
      ...(durationMs !== undefined && { durationMs: Math.round(durationMs) }),
    };
  }
  if (type === 'hold') {
    return {
      type,
      x: reqFiniteNumber(rec, 'x', ctx, 0),
      y: reqFiniteNumber(rec, 'y', ctx, 0),
      durationMs: Math.round(reqFiniteNumber(rec, 'durationMs', ctx, 1, MAX_HOLD_MS)),
    };
  }
  return undefined;
}

function parseScrollAction(rec: Record<string, unknown>, ctx: string): ComputerAction {
  const x = optFiniteNumber(rec, 'x', ctx, 0);
  const y = optFiniteNumber(rec, 'y', ctx, 0);
  const deltaX = optFiniteNumber(rec, 'deltaX', ctx);
  const deltaY = optFiniteNumber(rec, 'deltaY', ctx);
  return {
    type: 'scroll',
    ...(x !== undefined && { x }),
    ...(y !== undefined && { y }),
    ...(deltaX !== undefined && { deltaX }),
    ...(deltaY !== undefined && { deltaY }),
  };
}

async function parseKeyboardOrNavAction(
  type: string,
  rec: Record<string, unknown>,
  ctx: string,
  urlPolicy: ComputerUrlPolicy,
  driverKind: ComputerDriverKind,
): Promise<ComputerAction | undefined> {
  if (type === 'scroll') return parseScrollAction(rec, ctx);
  if (type === 'type') {
    const text = rec.text;
    if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT_LEN) {
      throw badRequest(`${ctx}.text must be a non-empty string (max ${MAX_TEXT_LEN} chars)`);
    }
    const delayMs = optFiniteNumber(rec, 'delayMs', ctx, 0, 1_000);
    return { type, text, ...(delayMs !== undefined && { delayMs: Math.round(delayMs) }) };
  }
  if (type === 'press') return { type, key: reqNonEmptyString(rec, 'key', ctx, 80) };
  if (type === 'key_hold') {
    return {
      type,
      key: reqNonEmptyString(rec, 'key', ctx, 80),
      durationMs: Math.round(reqFiniteNumber(rec, 'durationMs', ctx, 1, MAX_HOLD_MS)),
    };
  }
  if (type === 'wait') return { type, ms: Math.round(reqFiniteNumber(rec, 'ms', ctx, 0, MAX_WAIT_MS)) };
  if (type === 'navigate') {
    const rawUrl = reqNonEmptyString(rec, 'url', ctx, 2_000);
    const url = driverKind === 'android'
      ? await assertAllowedAndroidTarget(rawUrl, urlPolicy)
      : await assertAllowedTargetUrl(rawUrl, urlPolicy);
    return { type, url };
  }
  if (type === 'reload') return { type };
  return undefined;
}

/** Validates one ComputerAction entry, enforcing URL/target policy on `navigate` actions. */
export async function parseComputerAction(
  raw: unknown,
  idx: number,
  urlPolicy: ComputerUrlPolicy,
  driverKind: ComputerDriverKind = 'browser',
): Promise<ComputerAction> {
  const ctx = `actions[${idx}]`;
  if (!isPlainObject(raw)) throw badRequest(`${ctx} must be an object`);
  const type = typeof raw.type === 'string' ? raw.type.trim() : '';
  const parsed = parsePointerAction(type, raw, ctx) ?? await parseKeyboardOrNavAction(type, raw, ctx, urlPolicy, driverKind);
  if (!parsed) throw badRequest(`${ctx}.type "${type}" is not a supported computer action`);
  return parsed;
}

/** Validates 1..20 actions (either `body.actions` array or a top-level single-action shorthand). */
export async function parseComputerActions(
  rawActions: unknown,
  urlPolicy: ComputerUrlPolicy,
  driverKind: ComputerDriverKind = 'browser',
): Promise<ComputerAction[]> {
  const list = Array.isArray(rawActions) ? rawActions : isPlainObject(rawActions) ? [rawActions] : null;
  if (!list || list.length === 0 || list.length > MAX_ACTIONS_PER_CALL) {
    throw badRequest(`actions must be a non-empty array of 1 to ${MAX_ACTIONS_PER_CALL} actions`);
  }
  return Promise.all(list.map((item, idx) => parseComputerAction(item, idx, urlPolicy, driverKind)));
}
