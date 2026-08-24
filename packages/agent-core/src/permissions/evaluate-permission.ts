import {
  type CompiledRuleset,
  compiledRulesetSchema,
  type PermissionDecision,
  type PermissionEvaluationInput,
  type PermissionRule,
  permissionEvaluationInputSchema,
  type RulesetLayerTag,
} from '@worksmith/protocol';

import { ruleMatches } from './rule-match.js';

/**
 * Pure permission evaluator (W3 §D3). Given a gated tool call's
 * {@link PermissionEvaluationInput} and a {@link CompiledRuleset}, returns the
 * effect the gate must enforce. The function reads no SQLite and has no side
 * effects — the compiler hands it the flattened ruleset in runtime-only context.
 *
 * Algorithm:
 *  1. Hardline-first: if any `hardlineBlocklist` rule matches, deny. No layer
 *     can override a hardline deny (hermes tier 1).
 *  2. Otherwise flatten the layers in their enforced order
 *     (defaults, posture, card, session) and take the LAST matching rule across
 *     the concatenation (opencode last-match-wins).
 *  3. If nothing matches, default to ask.
 *
 * Both a rule's `permission` and `pattern` fields are wildcard-matched against
 * the input's `permission` and `target` ({@link ruleMatches}). Matching is case
 * sensitive.
 *
 * THIS IS THE PRODUCTION EVALUATOR AND W5 DID NOT CHANGE IT. The specificity
 * evaluator (`evaluate-specificity.ts`) ships beside it under dual-eval shadow
 * mode: last match still decides every call in the product, the second answer is
 * recorded and never enforced, and the kill switch that restores this function
 * as the only evaluator is a flag with no migration behind it. The one edit this
 * file took was to stop spelling `ruleMatches` itself, so the two evaluators
 * cannot drift about which rules matched while they disagree about which one
 * wins.
 *
 * The verdict's `matchedRuleId` is the DURABLE id the matched rule carries — the
 * product row's own primary key where a row decided it (plan §7 W0b item 7).
 * A position renumbers when a rule is inserted above it, so it cannot be the
 * thing the specificity rewrite logs its disagreements against, nor the thing
 * the effective-access projection cites as the reason a run may reach something.
 */
export function evaluatePermission(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
): PermissionDecision {
  const validInput = permissionEvaluationInputSchema.parse(input);
  const validRuleset = compiledRulesetSchema.parse(ruleset);
  return decideByLastMatch(validInput, validRuleset).decision;
}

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

/** The unconditional deny every evaluator answers a hardline match with. */
export const HARDLINE_DECISION: PermissionDecision = {
  effect: 'deny',
  matchedLayer: 'hardline',
  matchedRuleId: 'hardline',
};

/** The `ask` fallthrough every evaluator answers an unmatched call with. */
export const DEFAULT_DECISION: PermissionDecision = {
  effect: 'ask',
  matchedLayer: 'default',
  matchedRuleId: 'default',
};

/**
 * True when the hardline blocklist claims this call. Shared by both evaluators
 * and never re-derived: a hardline deny is the one verdict that must be
 * identical under every evaluation strategy, so specificity can never allow a
 * hardline-denied action.
 */
export function hardlineDenies(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
): boolean {
  return ruleset.hardlineBlocklist.some((rule) => ruleMatches(rule, input));
}

/**
 * The last-match core, over ALREADY-VALIDATED inputs. Exported inside the
 * package so dual-eval can run both strategies against one parse instead of
 * paying the schema cost twice on the gate's hot path; the public entry point
 * above is the validating one.
 */
export function decideByLastMatch(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
): EvaluatedDecision {
  if (hardlineDenies(input, ruleset)) {
    return { decision: HARDLINE_DECISION, rule: null, index: null };
  }

  // findLast across the ordered concatenation of all layers.
  for (let layerIndex = ruleset.layers.length - 1; layerIndex >= 0; layerIndex -= 1) {
    const currentLayer = ruleset.layers[layerIndex];
    if (currentLayer === undefined) continue;

    for (let ruleIndex = currentLayer.rules.length - 1; ruleIndex >= 0; ruleIndex -= 1) {
      const rule = currentLayer.rules[ruleIndex];
      if (rule !== undefined && ruleMatches(rule, input)) {
        return {
          decision: {
            effect: rule.action,
            matchedLayer: currentLayer.layer,
            matchedRuleId: rule.id ?? positionalRuleId(currentLayer.layer, ruleIndex),
          },
          rule,
          index: ruleIndex,
        };
      }
    }
  }

  return { decision: DEFAULT_DECISION, rule: null, index: null };
}

/**
 * The FALLBACK identifier, for a matched rule that carries no durable id.
 *
 * Every rule `compileRulesetForAgent` emits carries one, so in the product this
 * is reached by exactly one path: the gate appends an in-memory session allow
 * the instant the user answers "Always allow", and that rule is minted at the
 * gate rather than compiled from the durable row being written beside it. The
 * rule is transient — the next recompile reads the durable row and the session
 * rule comes back with the row's real id — but it decides calls while it exists,
 * and a rule that decides a call must be reportable.
 *
 * Positional, and therefore explicitly NOT durable: it is stable for a given
 * compiled ruleset and moves the moment a rule is inserted above it. It is the
 * honest answer to "which rule?" when the ruleset was assembled from no row, not
 * a second identity scheme. Callers that need durable identity should treat a
 * `layer#index` value as "unattributed".
 */
export function positionalRuleId(layer: RulesetLayerTag, ruleIndex: number): string {
  return `${layer}#${ruleIndex}`;
}
