import { boundWorkspaceAppDecision } from './workspace-app-policy.js';
// The SPECIFICITY evaluator (plan §7 W5): specificity-wins WITHIN a layer, with
// layer precedence preserved exactly as it is today.
//
// It is a sibling of `evaluate-permission.ts`, not a replacement, and under
// dual-eval shadow mode nothing in the product enforces what it returns. Read
// the two together — the only difference between them is which of a layer's
// MATCHING rules is picked:
//
//   last match  — the rule that happens to sit latest in the layer's array.
//   specificity — the rule that says the MOST about this call
//                 (`specificity.ts`), ties going to the safer action and, when
//                 the actions are equal too, to the later rule. That last clause
//                 is why this is a refinement: where nothing distinguishes two
//                 rules, it answers exactly what last match answers.
//
// THREE THINGS ARE DELIBERATELY IDENTICAL, and each is load bearing:
//
//  1. THE HARDLINE COMES FIRST AND IS SHARED. `hardlineDenies` is imported, not
//     re-derived. Specificity must never allow a hardline-denied action, and the
//     way to guarantee that is for both evaluators to ask one function rather
//     than to agree.
//  2. THE LAYER WALK IS UNCHANGED. Layers are scanned from the last (session)
//     to the first (defaults) and the FIRST layer holding any match decides —
//     which is precisely what "last match across the concatenation" does. So a
//     session grant still outranks a card, a card still outranks a posture, and
//     specificity never reaches across a layer boundary. A disagreement whose
//     two verdicts name different layers is therefore a BUG, and dual-eval
//     classifies it as one rather than explaining it away.
//  3. THE FALLTHROUGH IS UNCHANGED. No match anywhere is still `ask`.

import type {
  CompiledRuleset,
  PermissionDecision,
  PermissionEvaluationInput,
} from '@worksmith/protocol';
import { compiledRulesetSchema, permissionEvaluationInputSchema } from '@worksmith/protocol';

import {
  DEFAULT_DECISION,
  type EvaluatedDecision,
  HARDLINE_DECISION,
  hardlineDenies,
  positionalRuleId,
} from './evaluate-permission.js';
import { ruleMatches } from './rule-match.js';
import { type RankedRule, selectMostSpecific } from './specificity.js';

/**
 * Evaluate a call under specificity-wins-within-layer. Same signature and same
 * verdict shape as {@link evaluatePermission}, so the two are interchangeable at
 * the gate's injection seam — which is what makes the kill switch a flag rather
 * than a migration.
 */
export function evaluatePermissionBySpecificity(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
): PermissionDecision {
  const validInput = permissionEvaluationInputSchema.parse(input);
  const validRuleset = compiledRulesetSchema.parse(ruleset);
  return decideBySpecificity(validInput, validRuleset).decision;
}

/**
 * The specificity core, over ALREADY-VALIDATED inputs — the mirror of
 * `decideByLastMatch`, and the entry dual-eval uses so one parse serves both
 * strategies.
 */
function decideBySpecificityWithoutWorkspace(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
): EvaluatedDecision {
  if (hardlineDenies(input, ruleset)) {
    return { decision: HARDLINE_DECISION, rule: null, index: null };
  }

  for (let layerIndex = ruleset.layers.length - 1; layerIndex >= 0; layerIndex -= 1) {
    const currentLayer = ruleset.layers[layerIndex];
    if (currentLayer === undefined) continue;

    const candidates: RankedRule[] = [];
    for (let ruleIndex = 0; ruleIndex < currentLayer.rules.length; ruleIndex += 1) {
      const rule = currentLayer.rules[ruleIndex];
      if (rule !== undefined && ruleMatches(rule, input))
        candidates.push({ rule, index: ruleIndex });
    }
    // An empty layer falls through to the next one down, exactly as last match
    // does — a layer with no opinion has no opinion.
    if (candidates.length === 0) continue;

    const winner = selectMostSpecific(candidates);
    if (winner === null) continue;
    return {
      decision: {
        effect: winner.rule.action,
        matchedLayer: currentLayer.layer,
        matchedRuleId: winner.rule.id ?? positionalRuleId(currentLayer.layer, winner.index),
      },
      rule: winner.rule,
      index: winner.index,
    };
  }

  return { decision: DEFAULT_DECISION, rule: null, index: null };
}

export function decideBySpecificity(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
): EvaluatedDecision {
  return boundWorkspaceAppDecision(
    input,
    ruleset,
    decideBySpecificityWithoutWorkspace(input, ruleset)
  );
}
