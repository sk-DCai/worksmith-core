// The SPECIFICITY SCORING FUNCTION (plan §7 W5). The written spec is
// `docs/dev/permission-specificity-scoring-2026-08-24.md`; this file is its
// executable half, and the golden corpus in `__tests__/fixtures` pins the two
// together. Change one and the corpus fails until the other follows.
//
// WHAT IT IS FOR. Within one layer the current evaluator takes the LAST matching
// rule, which makes the answer to "may this agent do this?" depend on the order
// rows happened to be written in. Two folder grants — `~/Design` and
// `~/Design/private` — decide a call by whichever the user created second, and
// nothing on any screen says so. Specificity replaces the coin flip with a
// stated rule: the narrower statement wins, because a person who writes a
// narrower statement is saying something MORE about that case, not less.
//
// WHAT IT IS DELIBERATELY NOT. It is not a risk model. The rule's ACTION plays
// no part in the score — a `deny` and an `allow` with the same shape score the
// same — because a scorer that preferred `deny` would make every broad
// prohibition unrefinable, and "never email outside the company, EXCEPT my
// team" is exactly the sentence the product promises to enforce. Strictness
// enters once and only once, as the TIE-BREAK below, where the two rules are
// equally specific and something has to give.
//
// THE THREE COMPARISONS, IN ORDER:
//
//  1. TARGET shape. The permission key is a closed vocabulary this repo writes
//     (`fs.write`, `capability.execute`); the target is the open one the user
//     scopes — a path, a connection, a capability plus the argument that
//     matters. Every case W5 has to get right is a target narrowing, so the
//     target is compared first.
//  2. PERMISSION shape. Same scoring, applied to the key. Almost always a tie
//     in practice: the compiler emits an exact key on every rule it makes.
//  3. STRICTNESS, then position. Equal shape means the two rules say equally
//     much, so the SAFER answer wins (deny > ask > allow) — which is what the
//     product's own Auto-review copy already promises the reader ("The most
//     specific rule wins; ties go to the safer answer"). Only when the actions
//     are equal too does position decide, and then it decides exactly as it does
//     today: the later rule in the layer. That last clause is what makes this a
//     REFINEMENT of last-match rather than a replacement — where nothing
//     distinguishes two rules, nothing changes.
//
// A shape is scored as: how COARSE the pattern is (does it cross `/`? does it
// wildcard at all?), then how much of it is literal, then how many wildcards it
// spends. Coarseness leads because it is categorical — a `**` can reach places
// no amount of literal prefix takes back — while literal length is the fine
// grain within one class.

import type { PermissionAction, PermissionRule } from '@worksmith/protocol';

import { patternShape } from './wildcard-matcher.js';

/**
 * How coarse a pattern is, highest = narrowest.
 *
 * `exact` cannot reach a string it does not spell. `segment` (`*` only) cannot
 * cross a `/`, so it stays inside one path segment / one argument. `crossing`
 * (`**`) can reach anything below it. The three are categorically different
 * reaches, which is why they outrank the character counts.
 */
export const PATTERN_CLASS = { crossing: 0, segment: 1, exact: 2 } as const;
export type PatternClass = (typeof PATTERN_CLASS)[keyof typeof PATTERN_CLASS];

/** One pattern's specificity, as the three numbers the ordering compares. */
export interface PatternSpecificity {
  /** {@link PATTERN_CLASS} — categorical reach. Higher is narrower. */
  readonly patternClass: PatternClass;
  /** Characters the pattern spells exactly. Higher is narrower. */
  readonly literalLength: number;
  /** Wildcard tokens spent. LOWER is narrower, so it is compared inverted. */
  readonly wildcardTokens: number;
}

/** A rule's specificity: its target shape and its permission-key shape. */
export interface RuleSpecificity {
  readonly target: PatternSpecificity;
  readonly permission: PatternSpecificity;
}

/** Score one pattern string. Pure and total; never throws. */
export function patternSpecificity(pattern: string): PatternSpecificity {
  const shape = patternShape(pattern);
  const patternClass: PatternClass =
    shape.doubleStarCount > 0
      ? PATTERN_CLASS.crossing
      : shape.starCount > 0
        ? PATTERN_CLASS.segment
        : PATTERN_CLASS.exact;
  return {
    patternClass,
    literalLength: shape.literalLength,
    wildcardTokens: shape.starCount + shape.doubleStarCount,
  };
}

/** Score one rule: `pattern` as the target shape, `permission` as the key shape. */
export function ruleSpecificity(rule: PermissionRule): RuleSpecificity {
  return {
    target: patternSpecificity(rule.pattern),
    permission: patternSpecificity(rule.permission),
  };
}

/** Positive when `left` is narrower than `right`; 0 when they are equally so. */
export function comparePatternSpecificity(
  left: PatternSpecificity,
  right: PatternSpecificity
): number {
  if (left.patternClass !== right.patternClass) return left.patternClass - right.patternClass;
  if (left.literalLength !== right.literalLength) return left.literalLength - right.literalLength;
  // Inverted: spending FEWER wildcards to say the same thing is narrower.
  return right.wildcardTokens - left.wildcardTokens;
}

/**
 * Positive when `left` is more specific than `right`, negative when less, 0 when
 * the two rules are equally specific (target shape first, then permission shape
 * — see the header).
 */
export function compareRuleSpecificity(left: PermissionRule, right: PermissionRule): number {
  const leftScore = ruleSpecificity(left);
  const rightScore = ruleSpecificity(right);
  const byTarget = comparePatternSpecificity(leftScore.target, rightScore.target);
  if (byTarget !== 0) return byTarget;
  return comparePatternSpecificity(leftScore.permission, rightScore.permission);
}

/**
 * How SAFE an action is, highest = safest. Used only to break a specificity tie
 * (comparison 3 in the header), never as a component of specificity itself.
 */
export const ACTION_STRICTNESS: Readonly<Record<PermissionAction, number>> = {
  deny: 2,
  ask: 1,
  allow: 0,
};

/** Positive when `left` is stricter (safer) than `right`. */
export function compareStrictness(left: PermissionAction, right: PermissionAction): number {
  return ACTION_STRICTNESS[left] - ACTION_STRICTNESS[right];
}

/** One candidate rule, with the position it holds inside its own layer. */
export interface RankedRule {
  readonly rule: PermissionRule;
  readonly index: number;
}

/**
 * Positive when `left` should decide the call ahead of `right`, applying the
 * three comparisons in order. A total order over the candidates of one layer:
 * indices inside a layer are distinct, so the final clause never ties.
 */
export function compareCandidates(left: RankedRule, right: RankedRule): number {
  const bySpecificity = compareRuleSpecificity(left.rule, right.rule);
  if (bySpecificity !== 0) return bySpecificity;
  const byStrictness = compareStrictness(left.rule.action, right.rule.action);
  if (byStrictness !== 0) return byStrictness;
  return left.index - right.index;
}

/**
 * The candidate that decides, or null when there are none. Linear, allocation
 * free, and stable: it keeps the incumbent unless a challenger strictly beats
 * it, so an equal candidate never displaces the one already chosen.
 */
export function selectMostSpecific(candidates: readonly RankedRule[]): RankedRule | null {
  let winner: RankedRule | null = null;
  for (const candidate of candidates) {
    if (winner === null || compareCandidates(candidate, winner) > 0) winner = candidate;
  }
  return winner;
}
