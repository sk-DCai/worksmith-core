import type { PermissionDecision, PermissionRule } from '@worksmith/protocol';

/**
 * A verdict together with the rule that produced it.
 *
 * The rule rides beside the decision for exactly one consumer: dual-eval shadow
 * mode has to say WHY two evaluators disagreed, and "the shadow matched a
 * strictly narrower rule" is a statement about the two rules, not about the two
 * verdicts. `rule` is null for the hardline and no-match outcomes, which are
 * synthetic and carry no row.
 */
export interface EvaluatedDecision {
  readonly decision: PermissionDecision;
  readonly rule: PermissionRule | null;
  /** The deciding rule's index inside its layer, or null for a synthetic outcome. */
  readonly index: number | null;
}
