import type { ModelAttemptBilling, ModelDispatchCertainty } from './types.js';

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
  constructor(timeoutMs: number) {
    // A stalled stream has no complete result to reconcile. Terminalizing (or
    // retrying at the turn layer) is safe because external effects can only
    // occur through the separately durable tool lifecycle. Billing remains
    // unknown-after-interrupt via the non-pre-acceptance default.
    super('provider_idempotent', `model stream produced no data for ${timeoutMs}ms`);
    this.name = 'ModelStreamStallError';
  }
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
