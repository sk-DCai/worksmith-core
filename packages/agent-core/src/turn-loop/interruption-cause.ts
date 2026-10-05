// Why a model attempt was interrupted, as the closed `AttemptInterruptionCause`
// the attempt row carries beside its reason sentence (INTERRUPT-CAUSE-1).
//
// The reason sentence lumps every failure the loop cannot name into one
// residual ("model generation interrupted"): a dead connection, a provider 5xx,
// an abort. Those need different fixes, so the cause splits the residual using
// the same safe extractors the recovery policy and the R21 log line already
// trust. Nothing here reads a message, URL or response body.

import {
  type AttemptInterruptionCause,
  isAttemptInterruptionNetworkCode,
} from '@worksmith/protocol';
import type { AttemptSpendRefusal } from './attempt-spend-checkpoint.js';
import { isModelStreamStallError, type ModelInterruptionCause } from './model-dispatch-error.js';
import type { PreAcceptanceRejection } from './pre-acceptance-rejection.js';
import { apiCallStatusCode } from './recovery-policy.js';
import { transportErrorCode } from './transport-retry.js';

export interface InterruptionFacts {
  readonly interruptedDelivery: boolean;
  readonly lifecycleFailure: boolean;
  readonly dispatchRecorded: boolean;
  readonly duringCallCancellation: boolean;
  readonly spendRefusal: AttemptSpendRefusal | undefined;
  readonly preAcceptanceRejection: PreAcceptanceRejection | undefined;
  readonly interruption: ModelInterruptionCause;
  /** What the runner threw, read only through the whitelisted extractors below. */
  readonly cause: unknown;
}

/** How far down a `cause` chain to look for an abort. */
const MAX_CAUSE_DEPTH = 8;

/**
 * The cause, in the same precedence as the reason sentence
 * (`interruptionReason` in turn-outcomes.ts), so the two always describe the
 * same branch. The residual never comes back empty: what nothing names is
 * `unknown`.
 */
export function attemptInterruptionCause(facts: InterruptionFacts): AttemptInterruptionCause {
  if (facts.interruptedDelivery) return { kind: 'tool_delivery_lost' };
  if (facts.lifecycleFailure) return { kind: 'tool_lifecycle' };
  if (!facts.dispatchRecorded) return { kind: 'dispatch_marker_failed' };
  if (facts.duringCallCancellation) return { kind: 'cancelled' };
  if (facts.spendRefusal) return { kind: 'spend_refused', code: facts.spendRefusal };
  if (facts.preAcceptanceRejection) {
    const { kind, statusCode } = facts.preAcceptanceRejection;
    return { kind: 'provider_rejected', code: kind, status: statusCode };
  }
  switch (facts.interruption) {
    case 'durable_chunk_refused':
      return { kind: 'stream_refused' };
    case 'stream_stalled_before_output':
      return { kind: 'stall_no_output' };
    case 'stream_stalled_after_output':
      return isModelStreamStallError(facts.cause) && facts.cause.window === 'tool_input'
        ? { kind: 'stall_open_tool_input' }
        : { kind: 'stall_after_output' };
    case 'stream_error':
      return residualCause(facts.cause);
  }
}

function residualCause(cause: unknown): AttemptInterruptionCause {
  // Only a code the durable vocabulary holds: one it can't would fail the write.
  const code = transportErrorCode(cause);
  if (code !== undefined && isAttemptInterruptionNetworkCode(code))
    return { kind: 'transport_error', code };
  const status = apiCallStatusCode(cause);
  if (status !== undefined && status >= 400 && status <= 599) {
    return { kind: 'provider_error', status };
  }
  return isAbort(cause) ? { kind: 'aborted' } : { kind: 'unknown' };
}

function isAbort(cause: unknown): boolean {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    const candidate = current as { readonly name?: unknown; readonly cause?: unknown };
    if (candidate.name === 'AbortError') return true;
    current = candidate.cause;
  }
  return false;
}
