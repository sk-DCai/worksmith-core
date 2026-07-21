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
          matchedRuleId: ruleId(currentLayer.layer, ruleIndex),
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
 * A stable, non-empty identifier for the deciding rule. Compiled rules carry no
 * durable id in the protocol shape, so we derive one from the rule's position;
 * it satisfies {@link permissionDecisionSchema}'s `idSchema` and is
 * deterministic for the same compiled ruleset.
 */
function ruleId(layer: RulesetLayerTag, ruleIndex: number): string {
  return `${layer}#${ruleIndex}`;
}
