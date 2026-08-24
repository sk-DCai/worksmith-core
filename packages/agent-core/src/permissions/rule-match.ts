// The ONE "does this rule apply to this call?" predicate, shared by both
// evaluators (W5).
//
// It was three lines inside `evaluate-permission.ts` until the specificity
// evaluator arrived beside it. Copying it would have been the cheaper diff and
// the wrong one: dual-eval shadow mode compares two answers over the SAME rules,
// so a divergence in what "matches" means would show up as a stream of
// disagreements that are really one bug in a copy nobody noticed had drifted.
// The two evaluators are allowed to differ in which matching rule they PICK.
// They are not allowed to differ about which rules matched.

import type { PermissionEvaluationInput, PermissionRule } from '@worksmith/protocol';

import { matchesPattern } from './wildcard-matcher.js';

/**
 * True when `rule` applies to `input`. Both a rule's `permission` and `pattern`
 * fields are wildcard-matched, against the input's `permission` and `target`
 * respectively. Matching is case sensitive and whole-string anchored.
 */
export function ruleMatches(rule: PermissionRule, input: PermissionEvaluationInput): boolean {
  return (
    matchesPattern(rule.permission, input.permission) && matchesPattern(rule.pattern, input.target)
  );
}
