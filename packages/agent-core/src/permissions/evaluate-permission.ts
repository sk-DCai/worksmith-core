import {
  type CompiledRuleset,
  compiledRulesetSchema,
  type PermissionDecision,
  type PermissionEvaluationInput,
  type PermissionRule,
  permissionEvaluationInputSchema,
  type RulesetLayerTag,
} from '@worksmith/protocol';

import { matchesPattern } from './wildcard-matcher.js';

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
 * the input's `permission` and `target`. Matching is case sensitive.
 *
 * The verdict's `matchedRuleId` is the DURABLE id the matched rule carries — the
 * product row's own primary key where a row decided it (plan §7 W0b item 7).
 * Nothing about the algorithm above changed when that landed: the order, the
 * hardline precedence, the last-match rule and the `ask` fallthrough are
 * identical, and only the *name* the verdict reports for the deciding rule moved
 * from a position to an identity. That distinction is the point — a position
 * renumbers when a rule is inserted above it, so it cannot be the thing the
 * specificity rewrite (D4) logs its disagreements against, nor the thing the
 * effective-access projection cites as the reason a run may reach something.
 */
export function evaluatePermission(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset
): PermissionDecision {
  const validInput = permissionEvaluationInputSchema.parse(input);
  const validRuleset = compiledRulesetSchema.parse(ruleset);

  const hardlineMatch = validRuleset.hardlineBlocklist.some((rule) =>
    ruleMatches(rule, validInput)
  );
  if (hardlineMatch) {
    return { effect: 'deny', matchedLayer: 'hardline', matchedRuleId: 'hardline' };
  }

  // findLast across the ordered concatenation of all layers.
  for (let layerIndex = validRuleset.layers.length - 1; layerIndex >= 0; layerIndex -= 1) {
    const currentLayer = validRuleset.layers[layerIndex];
    if (currentLayer === undefined) continue;

    for (let ruleIndex = currentLayer.rules.length - 1; ruleIndex >= 0; ruleIndex -= 1) {
      const rule = currentLayer.rules[ruleIndex];
      if (rule !== undefined && ruleMatches(rule, validInput)) {
        return {
          effect: rule.action,
          matchedLayer: currentLayer.layer,
          matchedRuleId: rule.id ?? positionalRuleId(currentLayer.layer, ruleIndex),
        };
      }
    }
  }

  return { effect: 'ask', matchedLayer: 'default', matchedRuleId: 'default' };
}

function ruleMatches(rule: PermissionRule, input: PermissionEvaluationInput): boolean {
  return (
    matchesPattern(rule.permission, input.permission) && matchesPattern(rule.pattern, input.target)
  );
}

/**
 * The FALLBACK identifier, for a matched rule that carries no durable id.
 *
 * Every rule `compileRulesetForAgent` emits carries one, so in the product this
 * is reached by exactly one path: the gate appends an in-memory session allow
 * the instant the user answers "Always allow", and that rule is minted at the
 * gate rather than compiled from the `approval_grants` row being written beside
 * it. The rule is transient — the next recompile reads the durable row and the
 * session rule comes back with the grant's real id — but it decides calls while
 * it exists, and a rule that decides a call must be reportable.
 *
 * Positional, and therefore explicitly NOT durable: it is stable for a given
 * compiled ruleset and moves the moment a rule is inserted above it. It is the
 * honest answer to "which rule?" when the ruleset was assembled from no row, not
 * a second identity scheme. Callers that need durable identity should treat a
 * `layer#index` value as "unattributed".
 *
 * TODO(W0b): thread the minted `approval_grants.id` into the gate's
 * `appendSessionAllow` so even the transient rule is durable-identified; the
 * gate is another wave item's file.
 */
function positionalRuleId(layer: RulesetLayerTag, ruleIndex: number): string {
  return `${layer}#${ruleIndex}`;
}
