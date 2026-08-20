/**
 * The ATTEMPT-BOUNDARY spend checkpoint — the second of the ceiling's two
 * checkpoints (implementation plan §7 W0b item 6).
 *
 * WHY A SECOND CHECKPOINT EXISTS. `authorizeStart` opens once per RUN, and a
 * single agentic run carries hundreds of model dispatches. A control that only
 * runs at the door is a control the run walks past. This is the seam that sees
 * every dispatch.
 *
 * WHY THE BRACKET IS HERE AND NOT IN THE TURN LOOP. `reserve` must happen
 * before the credential lease and `settle` must happen after the provider has
 * answered — and exactly one dispatch happens in between. Bracketing the
 * dispatch itself is what makes "one dispatch, one liability row" structural
 * rather than a rule somebody has to remember: there is no path from reserve to
 * return that skips the settle, including the throwing ones.
 *
 * WHAT THIS MODULE REFUSES TO KNOW. Prices. `agent-core` is provider-agnostic
 * and has no catalog, so the port's implementation (the desktop composition,
 * over `SpendLedger` + `resolveReservation` in `@worksmith/db`) decides the
 * reservation amount and converts settled usage into microcents. This module
 * only guarantees the CALL ORDER and the settlement STATE. Nothing here
 * reimplements the ledger.
 *
 * THE STATE MAPPING IS THE NEVER-DOUBLE-BILL PROPERTY:
 *
 *   billing `none`                     -> `released`   (provably never dispatched)
 *   billing `reported` / `estimated`   -> `committed`  (with the usage we have)
 *   billing `unknown_after_interrupt`  -> `unknown`    (counted, permanently)
 *
 * The last row is the one that matters. If an unaccountable attempt stopped
 * counting against the window, the cheapest way past a spend cap would be to
 * kill the process mid-dispatch — and a redispatch on top of it would bill
 * twice for one generation. So `unknown` keeps its reservation, and the
 * recovery policy refuses to redispatch it automatically.
 */

import { ModelDispatchError } from './model-dispatch-error.js';
import { effectiveDispatchOutcome } from './recovery-policy.js';
import type { ModelStepResult, RunAgentTurnErrorKind } from './types.js';

/** Why the ledger would not admit this dispatch. A closed set. */
export type AttemptSpendRefusal =
  | 'over_ceiling'
  | 'suspended'
  | 'unpriced_model'
  /**
   * The ledger already holds a DIFFERENT liability under this attempt id — a
   * settled row, or a reservation at another amount.
   *
   * It is the odd one out: the first three are controls firing as designed, and
   * this one is an invariant violation on our side. It is a refusal all the same
   * because of what the ledger did with it: the conflict is raised by the
   * compare-and-reserve, BEFORE the credential lease, so the dispatch provably
   * never happened. Left as a bare throw it escaped the checkpoint uncaught, the
   * turn loop found no certainty to downgrade, and the run parked in
   * `outcome_unknown` — a dead end asking the user to reconcile a provider call
   * that was never made. Naming it here is what makes it classifiable.
   */
  | 'duplicate_attempt';

export type AttemptSpendReservation =
  | { readonly ok: true }
  | { readonly ok: false; readonly refused: AttemptSpendRefusal };

/** How a reservation ends. `microcents` is the port's job, not this module's. */
export interface AttemptSpendSettlement {
  readonly state: 'committed' | 'released' | 'unknown';
  /** Present only for `committed`, and only when the provider reported usage. */
  readonly usage?: ModelStepResult['usage'];
}

export interface ReserveAttemptSpendInput {
  readonly attemptId: string;
  readonly runId: string;
  readonly agentId?: string;
  readonly providerId: string;
  readonly modelId: string;
}

/**
 * The seam onto `@worksmith/db`'s `SpendLedger`. `reserve` is expected to do
 * `resolveReservation` (the missing-price policy) followed by
 * `reserveAttempt` (the atomic compare-and-reserve) — hence the third refusal
 * reason, which the ledger's own result type does not carry.
 */
export interface AttemptSpendCheckpointPort {
  reserve(
    input: ReserveAttemptSpendInput
  ): AttemptSpendReservation | Promise<AttemptSpendReservation>;
  settle(attemptId: string, settlement: AttemptSpendSettlement): void | Promise<void>;
}

/**
 * The user-visible reason for each refusal. Fixed strings: a durable record and
 * an error surface must never carry provider prose or a ledger internal.
 */
export const ATTEMPT_SPEND_REFUSAL_REASON: Readonly<Record<AttemptSpendRefusal, string>> = {
  over_ceiling: 'the workspace spend ceiling refused this model dispatch',
  suspended: 'the workspace is suspended and refused this model dispatch',
  unpriced_model: 'this model has no catalog price and no per-source maximum set',
  duplicate_attempt: 'the spend ledger already holds a liability for this attempt',
};

/**
 * The turn error each refusal ENDS THE RUN under.
 *
 * Distinct kinds, not one, because the reason is the whole value of the refusal:
 * the remedies are "wait or raise the ceiling", "resume the workspace" and
 * "price the model", and they are not interchangeable. The generic
 * `model_stream_failed` this used to collapse into publishes as "A safe
 * response could not be read." — which describes a defect the user cannot act
 * on, about a control that fired exactly as designed.
 *
 * It lives beside the refusal set rather than in the turn loop so that a further
 * refusal cannot be added without answering for how the run reports it —
 * `duplicate_attempt` being the case in point. It is the one refusal with NO
 * user remedy: nothing the user configures caused it and nothing they change
 * fixes it, so it reports as `validation` (published as
 * `internal_boundary_error`, "ours to fix, worth retrying") rather than claiming
 * a spending or workspace decision the user never made.
 */
export const ATTEMPT_SPEND_REFUSAL_TURN_ERROR: Readonly<
  Record<AttemptSpendRefusal, RunAgentTurnErrorKind>
> = {
  over_ceiling: 'spend_ceiling_reached',
  suspended: 'workspace_suspended',
  unpriced_model: 'model_unpriced',
  duplicate_attempt: 'validation',
};

/**
 * A refusal, surfaced as a dispatch error.
 *
 * It is deliberately a `ModelDispatchError` with `pre_acceptance` certainty and
 * `none` billing: that is the EXISTING surfacing for "the provider was never
 * called, nothing was generated, nothing was billed". Reusing it means the turn
 * loop already does the right thing — the attempt is recorded as a no-spend
 * pre-acceptance failure, the run ends FAILED rather than parking in
 * `outcome_unknown`, and the task stays retryable once the user raises the
 * ceiling, lifts the suspension, or sets a price.
 */
export class AttemptSpendRefusedError extends ModelDispatchError {
  readonly refused: AttemptSpendRefusal;

  constructor(refused: AttemptSpendRefusal) {
    super('pre_acceptance', ATTEMPT_SPEND_REFUSAL_REASON[refused], undefined, { status: 'none' });
    this.name = 'AttemptSpendRefusedError';
    this.refused = refused;
  }
}

/** Stable across module-loader copies where `instanceof` is not. */
export function isAttemptSpendRefusedError(cause: unknown): cause is AttemptSpendRefusedError {
  return (
    cause instanceof AttemptSpendRefusedError ||
    (typeof cause === 'object' &&
      cause !== null &&
      (cause as { readonly name?: unknown }).name === 'AttemptSpendRefusedError')
  );
}

/** A reservation that has been taken and owes exactly one settlement. */
export interface OpenAttemptReservation {
  settle(settlement: AttemptSpendSettlement): Promise<void>;
}

/** A reservation nobody took, so nothing is owed. Keeps the caller branch-free. */
const NO_RESERVATION: OpenAttemptReservation = { settle: async () => {} };

/**
 * Take a reservation for one dispatch, or throw the visible refusal.
 *
 * With no port configured this is a no-op: `agent-core` runs in tests and in
 * compositions that have no ledger, and a spend control that cannot be
 * satisfied must not become a spend control that blocks everything.
 */
export async function openAttemptReservation(
  port: AttemptSpendCheckpointPort | undefined,
  input: ReserveAttemptSpendInput
): Promise<OpenAttemptReservation> {
  if (port === undefined) return NO_RESERVATION;
  const reservation = await port.reserve(input);
  if (!reservation.ok) throw new AttemptSpendRefusedError(reservation.refused);
  let settled = false;
  return {
    async settle(settlement) {
      // One reservation, one settlement. A second call would be re-pricing a
      // closed attempt; the ledger already refuses that, and refusing here
      // keeps a settle-in-catch-after-settle-in-try from raising over the
      // original failure.
      if (settled) return;
      settled = true;
      try {
        await port.settle(input.attemptId, settlement);
      } catch {
        // A ledger write that fails must never change the DISPATCH's outcome.
        // Rethrowing here would do real damage in both directions: on the
        // success path it would turn a completed generation into a failed turn,
        // and on the failure path it would replace the ModelDispatchError the
        // certainty classification reads with a storage error.
        //
        // Swallowing does not lose the money. The reservation simply stays
        // `reserved`, and `SpendLedger.repairStale` settles it PESSIMISTICALLY
        // as `unknown` at the reserved amount — which is the same backstop a
        // process killed between reserve and answer relies on, and the same one
        // the plan specifies for stale rows ("never silently dropped").
      }
    },
  };
}

/** A dispatch that returned. Usage may be absent; the ledger then keeps the reservation. */
export function settlementForResult(result: ModelStepResult): AttemptSpendSettlement {
  const usage = result.usage;
  const reported =
    usage !== undefined &&
    (typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number');
  return reported ? { state: 'committed', usage } : { state: 'committed' };
}

/**
 * A dispatch that threw. See the state mapping at the top of this file.
 *
 * `modelContentStreamed` is what separates "the request was refused whole" from
 * "the stream died partway": the same 429 means different things on either side
 * of the first generated token, and only the first is a release.
 */
export function settlementForFailure(
  cause: unknown,
  modelContentStreamed: boolean
): AttemptSpendSettlement {
  const { billingStatus } = effectiveDispatchOutcome(cause, modelContentStreamed);
  switch (billingStatus) {
    case 'none':
      return { state: 'released' };
    case 'reported':
    case 'estimated':
      return { state: 'committed' };
    default:
      return { state: 'unknown' };
  }
}
