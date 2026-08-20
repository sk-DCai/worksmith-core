/**
 * Consecutive-empty-response guard (plan §7 W0b item 11; §3.2 "guards").
 *
 * Ported from hermes-agent@9162ea6 `agent/empty_response_guard.py` (272 lines →
 * ~100 here): `EmptyAttempt`/`signature` at :72-84, `record_empty_attempt` at
 * :204-231, `deterministic_empty` at :234-251. The incident behind it is the
 * "charged ~$2.33 for an empty answer" class — a provider reports a successful
 * completion that carries no output, the loop re-sends the whole conversation,
 * and the user is billed once per attempt for a turn that produces nothing.
 *
 * The donor's evidence rule is kept exactly, because it is what keeps the guard
 * off healthy turns: a step counts as empty only when usage is PRESENT and
 * reports zero output tokens (:234-251). Missing usage fails OPEN — a provider
 * that tells us nothing about a generation is not evidence that there was none
 * — and reasoning tokens count as real generation (:197-201), so a step that
 * thought but did not speak is a model working, not a model stuck.
 *
 * One arm of the donor is deliberately NOT ported: the cost-aware retry budget
 * (:254-264). Our per-dispatch spend control is the W0b liability ledger at the
 * dispatch seam, not a guard-local cost estimate.
 *
 * State is per instance and in-memory only — there is no table and no
 * cross-crash persistence (the same contract as `permissions/doom-loop.ts`). A
 * resumed run therefore starts with a fresh streak, which is the safe direction:
 * the guard can only ever be later than it might have been, never earlier.
 */

/**
 * Consecutive empty steps that trip the guard. Two, matching Hermes'
 * deterministic-empty threshold (:245): one empty step is a transient worth
 * paying for again; the second from the same signature is the same prompt
 * producing the same nothing, and every further step is money for no work.
 */
export const DEFAULT_EMPTY_RESPONSE_THRESHOLD = 2;

/** The durable reason code this guard reports; a closed, app-authored vocabulary. */
export const EMPTY_RESPONSE_REASON = 'empty_responses';

export interface EmptyResponseObservation {
  /** The model-visible text of the step. */
  readonly text: string;
  /** Whether the step issued at least one tool call (a step that acted is never empty). */
  readonly hasToolCalls: boolean;
  /**
   * Whether the step generated output the transcript does not show (reasoning).
   * Vetoes the emptiness classification — Hermes `empty_response_guard.py:197-201`.
   */
  readonly generatedHiddenOutput?: boolean;
  /**
   * Reported output tokens. REQUIRED evidence: absent, the observation cannot be
   * classified as empty at all (donor's fail-open rule); present and positive,
   * the model generated something we did not surface and the streak clears.
   */
  readonly outputTokens?: number;
  /**
   * What makes two empties "the same failure" — Hermes' `(model, provider,
   * finish_reason)` signature (:82-84). A change starts a new streak, because a
   * different shape of empty is not evidence that this one is deterministic.
   */
  readonly signature: string;
}

export class EmptyResponseGuard {
  private readonly threshold: number;
  private signature: string | null = null;
  private streak = 0;

  constructor(threshold: number = DEFAULT_EMPTY_RESPONSE_THRESHOLD) {
    this.threshold = Number.isInteger(threshold) && threshold > 0 ? threshold : 1;
  }

  /**
   * Record one step and report the durable reason code when the streak reaches
   * the threshold, or `null` while the turn is still allowed to continue.
   *
   * Fails OPEN in every ambiguous case: anything that is not provably an empty
   * step clears the streak rather than extending it.
   */
  observe(observation: EmptyResponseObservation): string | null {
    if (!isEmptyStep(observation)) {
      this.signature = null;
      this.streak = 0;
      return null;
    }
    this.streak = observation.signature === this.signature ? this.streak + 1 : 1;
    this.signature = observation.signature;
    return this.streak >= this.threshold ? EMPTY_RESPONSE_REASON : null;
  }
}

/**
 * A step is empty when it neither said anything nor did anything AND the
 * provider's own meter agrees it generated nothing. Everything else — a tool
 * call, hidden reasoning, a positive token count, or a meter that reported
 * nothing at all — fails open.
 */
function isEmptyStep(observation: EmptyResponseObservation): boolean {
  if (observation.hasToolCalls) return false;
  if (observation.generatedHiddenOutput === true) return false;
  if (observation.outputTokens !== 0) return false;
  return observation.text.trim().length === 0;
}
