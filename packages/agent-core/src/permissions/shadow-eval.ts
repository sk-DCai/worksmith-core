// DUAL-EVAL SHADOW MODE (plan §7 W5): run both evaluators on one call, enforce
// exactly one of them, and record where they differ.
//
// THE ONE INVARIANT THIS FILE EXISTS TO HOLD: in `shadow` mode the value handed
// back to the gate is the PRODUCTION decision object itself — not a copy, not a
// merge, not "the production decision unless the shadow is stricter". There is
// no branch anywhere below where a shadow verdict can reach the return value in
// shadow mode, and the observer cannot change it either: it is called after the
// decision is chosen, its return value is discarded, and a throw from it is
// swallowed. A permission engine fails dangerously, and the dangerous failure
// here is a well-meant "the shadow said deny, so let us be safe" — which would
// make the shadow enforceable without anyone deciding to flip it.
//
// THE KILL SWITCH IS `last-match`, and it is stronger than "ignore the shadow":
// no second evaluation is performed at all, so a fault in the new evaluator
// (a crash, a hang, a memory cost) cannot be reached from the hot path. It
// restores byte-for-byte the behaviour of the build before W5 with no migration
// behind it, because nothing durable this wave writes is ever read back by the
// gate — the observation log is append-only evidence, not state.

import type {
  CompiledRuleset,
  PermissionAction,
  PermissionDecision,
  PermissionEvaluationInput,
  PermissionEvaluatorMode,
  PermissionRule,
  PermissionShadowClass,
  PermissionShadowDirection,
} from '@worksmith/protocol';
import { compiledRulesetSchema, permissionEvaluationInputSchema } from '@worksmith/protocol';

import { decideByLastMatch, type EvaluatedDecision } from './evaluate-permission.js';
import { decideBySpecificity } from './evaluate-specificity.js';
import { compareRuleSpecificity, compareStrictness } from './specificity.js';

/** Both verdicts for one call, plus the classified difference when there is one. */
export interface DualEvaluation {
  /** What the gate enforces in `shadow` and `last-match` mode. */
  readonly production: PermissionDecision;
  /** What specificity would enforce. Never enforced in `shadow` mode. */
  readonly shadow: PermissionDecision;
  /** Null when the two effects agree — the overwhelmingly common case. */
  readonly disagreement: ShadowDisagreement | null;
}

/** A classified difference between the two evaluators, ready to be recorded. */
export interface ShadowDisagreement {
  readonly permission: string;
  readonly target: string;
  readonly production: PermissionDecision;
  readonly shadow: PermissionDecision;
  readonly direction: PermissionShadowDirection;
  readonly class: PermissionShadowClass;
}

/**
 * Evaluate one call under BOTH strategies, validating the inputs once.
 *
 * The single parse is the reason this exists rather than two public calls: the
 * gate evaluates on every tool call and `compiledRulesetSchema.parse` walks the
 * whole ruleset, so paying it twice would make shadow mode a measurable tax on
 * a security hot path — and a tax is a reason someone later turns the
 * observation off.
 */
export function evaluateDual(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
): DualEvaluation {
  const validInput = permissionEvaluationInputSchema.parse(input);
  const validRuleset = compiledRulesetSchema.parse(ruleset);
  const production = decideByLastMatch(validInput, validRuleset);
  const shadow = decideBySpecificity(validInput, validRuleset);
  return {
    production: production.decision,
    shadow: shadow.decision,
    disagreement: classifyDisagreement(validInput, production, shadow),
  };
}

/**
 * Classify the difference between two verdicts, or return null when their
 * EFFECTS agree.
 *
 * Only the effect counts as a disagreement. The two evaluators can legitimately
 * name different rules while reaching the same answer — two `allow` rules over
 * the same folder, say — and recording those would bury the rows that matter
 * under thousands that do not.
 */
export function classifyDisagreement(
  input: PermissionEvaluationInput,
  production: EvaluatedDecision,
  shadow: EvaluatedDecision
): ShadowDisagreement | null {
  if (production.decision.effect === shadow.decision.effect) return null;
  const direction = directionOf(production.decision.effect, shadow.decision.effect);
  return {
    permission: input.permission,
    target: input.target,
    production: production.decision,
    shadow: shadow.decision,
    direction,
    class: classOf(production, shadow, direction),
  };
}

/**
 * `widened` when the shadow verdict is more permissive than the enforced one —
 * the allow-regression direction the soak's exit bar is about. Everything else
 * is `tightened`, because the two effects are known to differ here.
 */
function directionOf(
  production: PermissionAction,
  shadow: PermissionAction
): PermissionShadowDirection {
  return compareStrictness(shadow, production) < 0 ? 'widened' : 'tightened';
}

/**
 * See `permissionShadowClassSchema` for what each class means and why.
 *
 * `direction` is passed in rather than recomputed. A matched rule's effect IS
 * its action, so the two would always agree — and a second derivation of "which
 * way did this move?" beside the first is how a report comes to say `widened` in
 * one column and `narrowed` in the next.
 */
function classOf(
  production: EvaluatedDecision,
  shadow: EvaluatedDecision,
  direction: PermissionShadowDirection
): PermissionShadowClass {
  if (production.decision.matchedLayer !== shadow.decision.matchedLayer) return 'layer_shift';
  const productionRule: PermissionRule | null = production.rule;
  const shadowRule: PermissionRule | null = shadow.rule;
  // A synthetic outcome (hardline, no match) on one side and a rule on the
  // other cannot happen while the layers agree — hardline and default are their
  // own layers — so this is the impossible branch, reported as such.
  if (productionRule === null || shadowRule === null) return 'unclassified';

  const bySpecificity = compareRuleSpecificity(shadowRule, productionRule);
  if (bySpecificity > 0) {
    return direction === 'widened' ? 'specificity_widened' : 'specificity_narrowed';
  }
  if (bySpecificity === 0) {
    // Equal shape: the only legal reason to differ is the safer-answer tie
    // break, which can never be the permissive direction.
    return compareStrictness(shadowRule.action, productionRule.action) > 0
      ? 'tie_break_safer'
      : 'unclassified';
  }
  // The shadow picked a LESS specific rule. `selectMostSpecific` cannot do that,
  // so this names a defect rather than a property of the ruleset.
  return 'unclassified';
}

/** Notified once per shadow evaluation. Must never throw into the gate. */
export interface ShadowObserver {
  /** Every dual evaluation, agreements included — the soak's denominator. */
  readonly onEvaluated?: (evaluation: DualEvaluation) => void;
  /** Effect disagreements only. */
  readonly onDisagreement?: (disagreement: ShadowDisagreement) => void;
}

/** The evaluator shape the gate injects (`agent-runtime`'s `EvaluatePermission`). */
export type PermissionEvaluator = (
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
) => PermissionDecision;

export interface CreatePermissionEvaluatorOptions {
  readonly mode: PermissionEvaluatorMode;
  readonly observer?: ShadowObserver;
}

/**
 * Build the evaluator the gate calls, for a mode.
 *
 * `last-match` returns the pre-W5 evaluator unchanged and never constructs a
 * shadow. `shadow` returns the production verdict and reports the pair.
 * `specificity` is the flip — it returns the specificity verdict — and nothing
 * in this wave selects it outside of tests.
 */
export function createPermissionEvaluator(
  options: CreatePermissionEvaluatorOptions
): PermissionEvaluator {
  const { mode, observer } = options;
  return (input, ruleset) => {
    if (mode === 'last-match') {
      const validInput = permissionEvaluationInputSchema.parse(input);
      const validRuleset = compiledRulesetSchema.parse(ruleset);
      return decideByLastMatch(validInput, validRuleset).decision;
    }
    const evaluation = evaluateDual(input, ruleset);
    report(observer, evaluation);
    // The ONE place a mode chooses a verdict. Written as a single expression so
    // there is nowhere for a later edit to slip a "…unless the shadow is
    // stricter" clause into the shadow path.
    return mode === 'specificity' ? evaluation.shadow : evaluation.production;
  };
}

/**
 * Hand the pair to the observer, absorbing anything it throws.
 *
 * A recorder writes to SQLite, and a disk that is full or a table that is locked
 * must not turn into a permission failure. Losing an observation degrades the
 * soak's evidence, which delays a flip; letting the throw out would fail the
 * tool call, which breaks the product. The asymmetry decides it.
 */
function report(observer: ShadowObserver | undefined, evaluation: DualEvaluation): void {
  if (observer === undefined) return;
  try {
    observer.onEvaluated?.(evaluation);
    if (evaluation.disagreement !== null) observer.onDisagreement?.(evaluation.disagreement);
  } catch {
    // Deliberately swallowed; see above.
  }
}
