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
