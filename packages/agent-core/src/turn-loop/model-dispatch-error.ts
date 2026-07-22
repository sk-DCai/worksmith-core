import type { ModelAttemptBilling, ModelDispatchCertainty } from './types.js';

const MODEL_STREAM_STALL_BRAND = Symbol.for('@worksmith/agent-core/model-stream-stall');

export class ModelDispatchError extends Error {
  readonly certainty: ModelDispatchCertainty;
  readonly billing: ModelAttemptBilling;
  override readonly cause: unknown;

  constructor(
    certainty: ModelDispatchCertainty,
    message: string,
    cause?: unknown,
    billing: ModelAttemptBilling = certainty === 'pre_acceptance'
      ? { status: 'none' }
      : { status: 'unknown_after_interrupt' }
  ) {
    super(message);
    this.name = 'ModelDispatchError';
    this.certainty = certainty;
    this.billing = billing;
    this.cause = cause;
  }
}

/**
 * A provider stream that stopped producing data before its message lifecycle
 * completed. The dispatch/billing outcome can still be unknown, but the turn
 * itself has a definite failed outcome: no complete model result exists to
 * reconcile or resume.
 */
export class ModelStreamStallError extends ModelDispatchError {
  readonly [MODEL_STREAM_STALL_BRAND] = true;

  constructor(timeoutMs: number) {
    // A stalled stream has no complete result to reconcile. The live turn can
    // fail definitively, but the provider request and billing outcome remain
    // unknown. Do not label it idempotent: a crash between attempt interruption
    // and run finalization must never authorize an automatic redispatch.
    super('unknown', `model stream produced no data for ${timeoutMs}ms`);
    this.name = 'ModelStreamStallError';
  }
}

/** Stable across workspace/module-loader copies where `instanceof` is not. */
export function isModelStreamStallError(cause: unknown): cause is ModelStreamStallError {
  return (
    cause instanceof ModelStreamStallError ||
    (cause !== null &&
      typeof cause === 'object' &&
      MODEL_STREAM_STALL_BRAND in cause &&
      cause[MODEL_STREAM_STALL_BRAND] === true)
  );
}

export function dispatchError(
  cause: unknown,
  fallbackCertainty: ModelDispatchCertainty = 'unknown'
): ModelDispatchError {
  if (cause instanceof ModelDispatchError) return cause;
  return new ModelDispatchError(
    fallbackCertainty,
    cause instanceof Error ? cause.message : 'model dispatch failed',
    cause
  );
}

export function isSafeToRetry(certainty: ModelDispatchCertainty): boolean {
  return (
    certainty === 'pre_acceptance' ||
    certainty === 'provider_idempotent' ||
    certainty === 'reconciled'
  );
}
