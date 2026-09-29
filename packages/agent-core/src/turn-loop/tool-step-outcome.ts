import { readSafeToolError } from '@worksmith/protocol';
import type { ModelMessage } from 'ai';
import type { StepSnapshot } from './types.js';

export const CONSECUTIVE_TOOL_FAILURE_LIMIT = 3;

/**
 * The durable attempt coordinate also advances for approval bookkeeping.
 * Replays merge into the original model snapshot; deferred sibling approvals
 * have always persisted exactly {}. Exclude those legacy placeholders as well.
 * Real SDK generations carry snapshot fields even when their output is empty.
 */
export function modelStepCount(steps: readonly StepSnapshot[]): number {
  return steps.filter((step) => Object.keys(step).length > 0).length;
}

type Part = Record<string, unknown>;
function part(value: unknown): Part | null {
  return value !== null && typeof value === 'object' ? (value as Part) : null;
}

function safeFailure(value: unknown): boolean {
  const result = part(value);
  return result?.ok === false && readSafeToolError(result.error) !== null;
}

export function isToolError(value: unknown): boolean {
  const record = part(value);
  if (!record) return false;
  const output = part(record.output);
  return (
    ['tool-error', 'tool-input-error', 'tool-output-error'].includes(String(record.type)) ||
    ['input-error', 'output-error'].includes(String(record.state)) ||
    Object.hasOwn(record, 'error') ||
    output?.type === 'error-text' ||
    output?.type === 'error-json' ||
    safeFailure(output) ||
    (output?.type === 'json' && safeFailure(output.value))
  );
}

/** Match identities, not counts: duplicate results cannot settle a missing call. */
export function toolStepOutcome(step: StepSnapshot): 'none' | 'unresolved' | 'failed' | 'resolved' {
  const calls = step.toolCalls ?? [];
  if (calls.length === 0) return 'none';
  const results = stepToolResults(step);
  let failures = 0;
  for (const call of calls) {
    const id = part(call)?.toolCallId;
    if (typeof id !== 'string' || !results.has(id)) return 'unresolved';
    if (isToolError(results.get(id))) failures += 1;
  }
  return failures === calls.length ? 'failed' : 'resolved';
}

/** Each settled call's result or error in one step, by call id; an error wins over a result. */
export function stepToolResults(step: StepSnapshot): ReadonlyMap<string, unknown> {
  const results = new Map<string, unknown>();
  for (const value of [
    ...(step.toolResults ?? []),
    ...(Array.isArray(step.content) ? step.content : []),
    ...(Array.isArray(step.toolErrors) ? step.toolErrors : []),
  ]) {
    const record = part(value);
    if (!record || typeof record.toolCallId !== 'string') continue;
    if (record.type === 'tool-call' || record.type === 'tool-approval-request') continue;
    if (record.type === 'tool-result' || isToolError(record) || Object.hasOwn(record, 'output')) {
      // A contradictory error/result is a failure, never evidence of success.
      if (!isToolError(results.get(record.toolCallId))) results.set(record.toolCallId, record);
    }
  }
  return results;
}

/** Suspended calls settle in SDK replay history, not in its new generation. */
export function settleReplayedToolSteps(
  steps: readonly StepSnapshot[],
  messages: readonly ModelMessage[]
): readonly StepSnapshot[] {
  const results = messages.flatMap((message) =>
    message.role === 'tool' && Array.isArray(message.content)
      ? message.content.filter((value) => value.type === 'tool-result')
      : []
  );
  if (results.length === 0) return steps;
  return steps.map((step) => {
    if (toolStepOutcome(step) !== 'unresolved') return step;
    const ids = new Set((step.toolCalls ?? []).map((value) => part(value)?.toolCallId));
    const settled = results.filter((value) => ids.has(value.toolCallId));
    return settled.length > 0
      ? { ...step, toolResults: [...(step.toolResults ?? []), ...settled] }
      : step;
  });
}

/** Derived from durable snapshots; approval/restart cannot refill this budget. */
export function consecutiveToolFailures(steps: readonly StepSnapshot[]): number {
  let failures = 0;
  for (const step of steps) {
    const outcome = toolStepOutcome(step);
    if (outcome === 'failed') failures += 1;
    if (outcome === 'resolved') failures = 0;
    // Empty deferred-approval snapshots and unresolved suspensions are not
    // completed tool steps. Neither consumes nor resets the failure budget.
  }
  return failures;
}

export function toolFailureLimitReached(steps: readonly StepSnapshot[]): boolean {
  return consecutiveToolFailures(steps) >= CONSECUTIVE_TOOL_FAILURE_LIMIT;
}
