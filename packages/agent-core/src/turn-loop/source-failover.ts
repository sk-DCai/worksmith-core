/**
 * WHEN a rate-limited dispatch may be offered another source — the outer loop's
 * half of W4's per-capability fallback (implementation plan §3.2-3, §3.2-4, §7
 * W4 acceptance 3).
 *
 * THE SPLIT, AND WHY IT IS WHERE IT IS. Three layers decide a fallback, each
 * narrower than the one above it, and none of them may widen its predecessor:
 *
 *  1. `run-agent-turn` has already refused everything `isSafeToRetry` refuses,
 *     before this module is consulted at all.
 *  2. THIS module decides whether the failure is even the KIND of failure a
 *     source-level fallback answers — a rate limit, on an outcome that provably
 *     generated nothing, whose spend is accounted.
 *  3. `@worksmith/inference`'s `fallbackIsLegal` makes the final call
 *     (`pre_acceptance`, plus `provider_idempotent` for an idempotent target)
 *     and `fallbackChainFor` says where a legal fallback goes.
 *
 * Layer 3 lives in a package `agent-core` may not import (the
 * `package-dag-agent-core` cruise rule admits `@worksmith/protocol` and nothing
 * else), which is exactly why the certainty vocabulary is passed through as
 * DATA to a port rather than re-decided here. A second copy of the legality gate
 * is a second thing to widen by accident, and the bill for widening it is
 * Hermes' — one 429 that became nine billed calls per turn.
 *
 * WHAT THIS MODULE REFUSES TO KNOW: sources, quotas, cooldown instants,
 * credentials, HTTP. It knows a recovery decision and a port.
 */

import { isSafeToRetry } from './model-dispatch-error.js';
import type { RecoveryDecision } from './recovery-policy.js';
import type {
  ProviderDispatchRef,
  SourceDispatchFailure,
  SourceFailoverOutcome,
  SourceFailoverPort,
  SourceFallbackTarget,
} from './types.js';

/**
 * Why a failed dispatch was not put to the source layer at all. Closed, and
 * every member is a NARROWING of something the loop already decided — nothing
 * here can admit a dispatch the recovery policy refused.
 */
export type SourceFailoverRefusal =
  | 'no_port'
  | 'not_rate_limited'
  | 'outcome_not_safe_to_retry'
  | 'billing_unknown_after_interrupt'
  | 'attempts_exhausted';

export interface SourceFailoverEligibility {
  readonly consult: boolean;
  /** Present exactly when `consult` is false. */
  readonly refusedBecause?: SourceFailoverRefusal;
}

/**
 * May this recovery decision be put to the source layer?
 *
 * WHY `wait_too_long` IS DELIBERATELY ABSENT from the refusals. A provider that
 * answers "come back in four hours" produces an `abort-visible` decision with
 * `refusedRetryBecause: 'wait_too_long'` — and that is the single case a
 * fallback exists FOR. Refusing to consult on it would mean the source layer
 * only ever ran when waiting was already viable, which is the opposite of the
 * point.
 *
 * WHY `attempts_exhausted` IS PRESENT. A fallback dispatch is a real provider
 * call on a real budget. The step's attempt ceiling is the only bound on how
 * many of those one step can make, and spending past it because the next call
 * happens to go somewhere else is how a rate limit turns into a bill.
 */
export function sourceFailoverEligibility(input: {
  readonly decision: RecoveryDecision;
  readonly hasPort: boolean;
}): SourceFailoverEligibility {
  if (!input.hasPort) return refused('no_port');
  if (input.decision.category !== 'rate_limit') return refused('not_rate_limited');
  // Belt-and-braces with the certainty gate below, and written out because it is
  // the property the gate test pins: an attempt whose spend nobody can account
  // for is surfaced to the user and NEVER redispatched — anywhere.
  if (input.decision.billingStatus === 'unknown_after_interrupt') {
    return refused('billing_unknown_after_interrupt');
  }
  if (!isSafeToRetry(input.decision.certainty)) return refused('outcome_not_safe_to_retry');
  if (input.decision.refusedRetryBecause === 'attempts_exhausted') {
    return refused('attempts_exhausted');
  }
  return { consult: true };
}

/** What the turn loop should do once the source layer has answered. */
export type SourceFailoverStep =
  /** Nothing changed: obey the recovery decision exactly as before. */
  | { readonly kind: 'declined'; readonly because: SourceFailoverRefusal }
  /** The source layer ran. It may have frozen a source; it offered no rung. */
  | { readonly kind: 'no_fallback'; readonly outcome: SourceFailoverOutcome }
  /** Redispatch, on this rung, as a NEW durable attempt. */
  | { readonly kind: 'fallback'; readonly sourceId: string; readonly target: SourceFallbackTarget };

export interface ConsultSourceFailoverInput {
  readonly port: SourceFailoverPort | undefined;
  readonly decision: RecoveryDecision;
  readonly failure: Omit<SourceDispatchFailure, 'reason' | 'certainty' | 'billingStatus'>;
}

/**
 * Ask the source layer, once, about a failed dispatch.
 *
 * NEVER THROWS. A source layer that cannot answer — a locked database, a store
 * that refused a write — must not change what happened to the dispatch. The
 * loop falls through to the recovery decision it already had, which is the
 * behaviour of every composition with no source model at all.
 *
 * The certainty and billing status are copied from the RECOVERY DECISION rather
 * than re-derived, so the value the source layer narrows is the identical value
 * the retry gate was refused or admitted on. Two derivations of one fact is how
 * a fallback ends up legal on a certainty the retry was not.
 */
export async function consultSourceFailover(
  input: ConsultSourceFailoverInput
): Promise<SourceFailoverStep> {
  const eligibility = sourceFailoverEligibility({
    decision: input.decision,
    hasPort: input.port !== undefined,
  });
  if (!eligibility.consult || input.port === undefined) {
    return { kind: 'declined', because: eligibility.refusedBecause ?? 'no_port' };
  }
  let outcome: SourceFailoverOutcome;
  try {
    outcome = await input.port.onRateLimitedDispatch({
      ...input.failure,
      reason: 'rate_limit',
      certainty: input.decision.certainty,
      billingStatus: input.decision.billingStatus,
    });
  } catch {
    return { kind: 'no_fallback', outcome: { kind: 'not_source_backed' } };
  }
  if (outcome.kind !== 'fallback') return { kind: 'no_fallback', outcome };
  // FAIL CLOSED on the way back. A port that answered `fallback` for a dispatch
  // this module would not have consulted about is a port with a bug, and the
  // damage is a double bill — so the answer is re-checked against the same gate
  // rather than trusted because it was asked for.
  if (!sourceFailoverEligibility({ decision: input.decision, hasPort: true }).consult) {
    return { kind: 'no_fallback', outcome };
  }
  return { kind: 'fallback', sourceId: outcome.sourceId, target: outcome.target };
}

/**
 * The closed word a refused or completed consultation is RECORDED under.
 *
 * One vocabulary for the warning line and the durable event, so the two cannot
 * describe the same freeze differently. Nothing here is provider prose.
 */
export function sourceFailoverLogReason(step: SourceFailoverStep): string {
  if (step.kind === 'declined') return `source_failover_declined_${step.because}`;
  if (step.kind === 'fallback') return 'source_failover_fallback';
  if (step.outcome.kind === 'frozen') {
    return `source_failover_frozen_${step.outcome.refusedBecause}`;
  }
  return 'source_failover_not_source_backed';
}

/** The pairs one step has already dispatched against, oldest first. */
export function appendDispatchRef(
  attempted: readonly ProviderDispatchRef[],
  provider: ProviderDispatchRef
): readonly ProviderDispatchRef[] {
  const already = attempted.some(
    (ref) => ref.providerId === provider.providerId && ref.modelId === provider.modelId
  );
  return already
    ? attempted
    : [...attempted, { providerId: provider.providerId, modelId: provider.modelId }];
}

function refused(because: SourceFailoverRefusal): SourceFailoverEligibility {
  return { consult: false, refusedBecause: because };
}
