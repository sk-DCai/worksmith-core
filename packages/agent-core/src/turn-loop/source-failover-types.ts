// The source-failover contract between the turn loop and the app's source layer
// (W4 §3.2-4), split out of types.ts, which re-exports all of it.
import type { ProviderDescriptor } from '@worksmith/protocol';
import type { ModelAttemptBilling, ModelDispatchCertainty } from './types.js';

/**
 * Why the outer loop is asking about a source. ONE value today, and the enum
 * exists so a second one has to be added on purpose: `quota_exhausted` and
 * `auth` also render a source unusable, but the W4 acceptance item is about a
 * 429 and widening a freeze is how a transient limit becomes an outage.
 */
export type SourceDispatchFailureReason = 'rate_limit';

/** One (provider, model) pair this step has already dispatched against. */
export interface ProviderDispatchRef {
  readonly providerId: string;
  readonly modelId: string;
}

/**
 * What the outer loop tells the source layer about a dispatch that failed
 * (implementation plan §3.2-4: "429 → persist reset, freeze source, re-probe").
 *
 * `certainty` and `billingStatus` are W0b's own vocabulary, passed through
 * UNCHANGED. The source layer narrows them (`fallbackIsLegal` in
 * `@worksmith/inference` admits `pre_acceptance`, plus `provider_idempotent`
 * for an idempotent target); nothing anywhere may widen them.
 */
export interface SourceDispatchFailure {
  readonly runId: string;
  readonly agentId: string;
  /** The durable attempt that failed — the row carrying the rate-limit headers. */
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly stepIndex: number;
  readonly generation: number;
  /** The descriptor this dispatch actually used, fallback rungs included. */
  readonly provider: ProviderDescriptor;
  readonly reason: SourceDispatchFailureReason;
  readonly certainty: ModelDispatchCertainty;
  readonly billingStatus: ModelAttemptBilling['status'];
  /** Every pair already dispatched for THIS step, so a chain never revisits one. */
  readonly attempted: readonly ProviderDispatchRef[];
}

/**
 * Why a frozen source was not given a fallback. A closed set: the durable record
 * and the UI must be able to say which of these happened without carrying
 * provider prose.
 */
export type SourceFallbackRefusal =
  | 'certainty_not_admitted'
  | 'no_chain_declared'
  | 'chain_exhausted'
  | 'target_frozen'
  | 'target_ineligible'
  | 'target_not_dispatchable'
  /**
   * The rung is outside the set THIS run attested at its open (W4 §3.2-3) — a
   * policy edited while the run was live. Its own word rather than
   * `target_not_dispatchable`, because the remedy is different in kind: the
   * source is perfectly dispatchable and will serve the next run; it is this
   * run's reach that was fixed before the edit existed.
   */
  | 'target_not_attested';

/** The rung the next dispatch takes. Its descriptor is the fallback source's. */
export interface SourceFallbackTarget {
  readonly sourceId: string;
  readonly provider: ProviderDescriptor;
}

/**
 * What the source layer did about it.
 *
 * `frozen` and `fallback` BOTH report the freeze, because the freeze happens
 * either way: a source that answered 429 is unusable whether or not anywhere
 * else can take the work. `not_source_backed` is the honest answer for a
 * dispatch whose provider is not an adopted source row (a bare descriptor, a
 * hermetic double), and it is why the turn loop's behaviour is unchanged for
 * every composition that has no source model at all.
 */
export type SourceFailoverOutcome =
  | { readonly kind: 'not_source_backed' }
  | {
      readonly kind: 'frozen';
      readonly sourceId: string;
      readonly cooldownUntil: string | null;
      readonly refusedBecause: SourceFallbackRefusal;
    }
  | {
      readonly kind: 'fallback';
      readonly sourceId: string;
      readonly cooldownUntil: string | null;
      readonly target: SourceFallbackTarget;
    };

/**
 * The app-side source layer, seen from the turn loop (plan §7 W4 acceptance 3).
 *
 * It lives behind a port for the same reason the spend checkpoint does:
 * `agent-core` may import `@worksmith/protocol` and nothing else (the
 * `package-dag-agent-core` cruise rule), so the cooldown machine
 * (`@worksmith/inference`) and the source rows (`@worksmith/db`) are both out of
 * reach here. The loop decides WHEN to ask, using W0b's recovery vocabulary; the
 * implementation decides WHETHER a fallback is legal and WHERE it goes.
 */
export interface SourceFailoverPort {
  onRateLimitedDispatch(failure: SourceDispatchFailure): Promise<SourceFailoverOutcome>;
}
