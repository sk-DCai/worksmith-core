import type { RuntimeProviderId } from './provider-descriptor.js';

/**
 * Model-dispatch certainties after which the SAME request may be sent again
 * without risking a second, billed or effectful answer: it never reached the
 * provider, the provider deduplicates it, or reconciliation proved it absent.
 * The one list the runtime store and the turn loop both read (L1-6).
 */
export const RETRY_SAFE_DISPATCH_CERTAINTIES = [
  'pre_acceptance',
  'provider_idempotent',
  'reconciled',
] as const;
export type RetrySafeDispatchCertainty = (typeof RETRY_SAFE_DISPATCH_CERTAINTIES)[number];

export const isRetrySafeDispatchCertainty = (
  certainty: string | null | undefined
): certainty is RetrySafeDispatchCertainty =>
  certainty !== null &&
  certainty !== undefined &&
  (RETRY_SAFE_DISPATCH_CERTAINTIES as readonly string[]).includes(certainty);

/**
 * Routes on which a dispatch whose outcome is unknown may be RE-SENT after a
 * crash (L1-6, "retry-safe (own key)"): the person's own key, where the only
 * cost of a duplicate is tokens and a model call has no external effect. The
 * managed route keeps `outcome_unknown` (its billing and entitlement rules are
 * out of scope). Deliberately the own-key Bedrock route only, as the card says.
 */
export const OWN_KEY_RESEND_SAFE_PROVIDER_IDS = [
  'bedrock',
] as const satisfies readonly RuntimeProviderId[];

export const isOwnKeyResendSafeRoute = (providerId: string | null | undefined): boolean =>
  providerId !== null &&
  providerId !== undefined &&
  (OWN_KEY_RESEND_SAFE_PROVIDER_IDS as readonly string[]).includes(providerId);

/**
 * Whether an INTERRUPTED model attempt may be sent again from its checkpoint:
 * its certainty is retry-safe, or it ran on an own-key resend-safe route. The
 * one rule store recovery (requeue) and runtime resume (proceed) both apply, so
 * a run the store re-queues is never then refused at resume, or the reverse.
 */
export const isResendSafeModelAttempt = (attempt: {
  readonly dispatchCertainty: string | null | undefined;
  readonly providerId: string | null | undefined;
}): boolean =>
  isRetrySafeDispatchCertainty(attempt.dispatchCertainty) ||
  isOwnKeyResendSafeRoute(attempt.providerId);
