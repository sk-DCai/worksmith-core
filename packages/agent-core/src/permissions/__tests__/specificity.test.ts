// The scoring function itself, and the dual-eval machinery built on it.
// `golden-corpus.test.ts` covers the end-to-end verdicts; this file covers the
// ordering's own claims and the shadow contract that keeps them unenforced.

import type { CompiledRuleset, PermissionRule } from '@worksmith/protocol';
import {
  DEFAULT_PERMISSION_EVALUATOR_MODE,
  PERMISSION_SHADOW_SOAK,
  permissionShadowExplained,
  permissionShadowReadiness,
} from '@worksmith/protocol';
import { describe, expect, it, vi } from 'vitest';
import { evaluatePermissionBySpecificity } from '../evaluate-specificity.js';
import {
  createPermissionEvaluator,
  evaluateDual,
  type ShadowDisagreement,
} from '../shadow-eval.js';
import { compareRuleSpecificity, PATTERN_CLASS, patternSpecificity } from '../specificity.js';
import { patternShape } from '../wildcard-matcher.js';

const rule = (pattern: string, action: PermissionRule['action'] = 'allow'): PermissionRule => ({
  id: `rule-${pattern}-${action}`,
  permission: 'fs.write',
  pattern,
  action,
});

const cardRuleset = (rules: readonly PermissionRule[]): CompiledRuleset => ({
  agentId: 'agent-1',
  layers: [
    { layer: 'defaults', rules: [] },
    { layer: 'posture', rules: [] },
    { layer: 'card', rules: [...rules] },
    { layer: 'session', rules: [] },
  ],
  hardlineBlocklist: [],
});

describe('patternShape', () => {
  it('reports the SAME shape for patterns the matcher treats identically', () => {
    // `***` collapses to one `**`, and a `*` beside a `**` is subsumed. Two
    // patterns that match the same strings must score the same, or the ordering
    // would rank rules by a grammar the matcher does not implement.
    expect(patternShape('/a/***')).toEqual(patternShape('/a/**'));
    expect(patternShape('/a/****')).toEqual(patternShape('/a/**'));
  });

  it('counts only the literal characters', () => {
    expect(patternShape('/Users/jo/Design/**')).toEqual({
      literalLength: '/Users/jo/Design/'.length,
      starCount: 0,
      doubleStarCount: 1,
    });
  });
});

describe('patternSpecificity', () => {
  it('ranks reach before length: exact, then segment-bounded, then crossing', () => {
    expect(patternSpecificity('/a/b.md').patternClass).toBe(PATTERN_CLASS.exact);
    expect(patternSpecificity('/a/*.md').patternClass).toBe(PATTERN_CLASS.segment);
    expect(patternSpecificity('/a/**').patternClass).toBe(PATTERN_CLASS.crossing);
  });

  it('treats a refused (over-long) pattern as the least specific thing there is', () => {
    const refused = patternSpecificity(`/${'a'.repeat(1_000)}`);
    expect(refused.patternClass).toBe(PATTERN_CLASS.crossing);
    expect(refused.literalLength).toBe(0);
  });
});

describe('compareRuleSpecificity', () => {
  it('prefers the deeper of two nested subtree patterns', () => {
    expect(
      compareRuleSpecificity(rule('/Users/jo/Design/private/**'), rule('/Users/jo/Design/**'))
    ).toBeGreaterThan(0);
  });

  it('prefers a segment-bounded pattern over one that crosses slashes, even when shorter', () => {
    // `/a/*` says less in characters and MORE in reach: it cannot leave the
    // directory, while `/a/**/deeply/nested` can arrive from anywhere below.
    expect(compareRuleSpecificity(rule('/a/*'), rule('/a/**/deeply/nested'))).toBeGreaterThan(0);
  });

  it('is indifferent to the action — a deny and an allow of the same shape tie', () => {
    expect(compareRuleSpecificity(rule('/a/**', 'deny'), rule('/a/**', 'allow'))).toBe(0);
  });

  it('falls back to the permission key when the targets are equally specific', () => {
    const exactKey: PermissionRule = {
      id: 'a',
      permission: 'fs.write',
      pattern: '**',
      action: 'allow',
    };
    const wildKey: PermissionRule = { id: 'b', permission: '**', pattern: '**', action: 'allow' };
    expect(compareRuleSpecificity(exactKey, wildKey)).toBeGreaterThan(0);
  });
});

describe('evaluatePermissionBySpecificity', () => {
  it('breaks an exact tie toward the safer action, then toward the later rule', () => {
    const safer = evaluatePermissionBySpecificity(
      { permission: 'fs.write', target: '/Users/jo/Design/a.md' },
      cardRuleset([rule('/Users/jo/Design/**', 'allow'), rule('/Users/jo/Design/**', 'deny')])
    );
    expect(safer.effect).toBe('deny');

    // Same shape AND same action: nothing distinguishes them, so the later rule
    // decides exactly as last match would — the clause that makes this a
    // refinement rather than a replacement.
    const later = evaluatePermissionBySpecificity(
      { permission: 'fs.write', target: '/Users/jo/Design/a.md' },
      cardRuleset([
        { id: 'first', permission: 'fs.write', pattern: '/Users/jo/Design/**', action: 'allow' },
        { id: 'second', permission: 'fs.write', pattern: '/Users/jo/Design/**', action: 'allow' },
      ])
    );
    expect(later.matchedRuleId).toBe('second');
  });

  it('never reaches across a layer: an empty later layer falls through, a matched one decides', () => {
    const decision = evaluatePermissionBySpecificity(
      { permission: 'fs.write', target: '/Users/jo/Design/private/x.md' },
      {
        agentId: 'agent-1',
        layers: [
          { layer: 'defaults', rules: [] },
          { layer: 'posture', rules: [] },
          { layer: 'card', rules: [rule('/Users/jo/Design/private/**', 'deny')] },
          { layer: 'session', rules: [rule('/Users/jo/**', 'allow')] },
        ],
        hardlineBlocklist: [],
      }
    );
    // The session rule is broader, and it still wins: layer precedence first.
    expect(decision).toMatchObject({ effect: 'allow', matchedLayer: 'session' });
  });

  it('reports a positional id for a rule minted without one', () => {
    const decision = evaluatePermissionBySpecificity(
      { permission: 'fs.write', target: '/Users/jo/a.md' },
      cardRuleset([{ permission: 'fs.write', pattern: '/Users/jo/**', action: 'allow' }])
    );
    expect(decision.matchedRuleId).toBe('card#0');
  });
});

describe('dual-eval shadow mode', () => {
  const disagreeing = cardRuleset([
    rule('/Users/jo/Design/private/**', 'deny'),
    rule('/Users/jo/Design/**', 'allow'),
  ]);
  const input = { permission: 'fs.write', target: '/Users/jo/Design/private/pay.md' };

  it('ships in shadow mode by default', () => {
    expect(DEFAULT_PERMISSION_EVALUATOR_MODE).toBe('shadow');
  });

  it('enforces the production verdict while recording the shadow one', () => {
    const seen: ShadowDisagreement[] = [];
    const evaluate = createPermissionEvaluator({
      mode: 'shadow',
      observer: { onDisagreement: (entry) => seen.push(entry) },
    });
    // Last match takes the later, broader allow; specificity takes the deeper
    // deny. The gate gets the allow.
    expect(evaluate(input, disagreeing).effect).toBe('allow');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      direction: 'tightened',
      class: 'specificity_narrowed',
      production: { effect: 'allow' },
      shadow: { effect: 'deny' },
    });
  });

  it('classifies the widening direction separately', () => {
    // The exception-beats-prohibition shape: broad deny, narrow allow, written
    // so that last match denies. Specificity opens it, which is the direction
    // the soak holds for review.
    const widening = cardRuleset([
      rule('/Users/jo/Design/team/**', 'allow'),
      rule('/Users/jo/Design/**', 'deny'),
    ]);
    const dual = evaluateDual(
      { permission: 'fs.write', target: '/Users/jo/Design/team/notes.md' },
      widening
    );
    expect(dual.production.effect).toBe('deny');
    expect(dual.shadow.effect).toBe('allow');
    expect(dual.disagreement).toMatchObject({
      direction: 'widened',
      class: 'specificity_widened',
    });
  });

  it('classifies a safer tie break as its own class', () => {
    // Written deny-then-allow so last match takes the permissive one; the two
    // rules are the same shape, so specificity has only the safer-answer clause
    // to decide with.
    const dual = evaluateDual(
      { permission: 'fs.write', target: '/Users/jo/Design/a.md' },
      cardRuleset([rule('/Users/jo/Design/**', 'deny'), rule('/Users/jo/Design/**', 'allow')])
    );
    expect(dual.production.effect).toBe('allow');
    expect(dual.shadow.effect).toBe('deny');
    expect(dual.disagreement).toMatchObject({ direction: 'tightened', class: 'tie_break_safer' });
  });

  it('records nothing when the two agree, even if they matched different rules', () => {
    const dual = evaluateDual(
      { permission: 'fs.write', target: '/Users/jo/Design/private/x.md' },
      cardRuleset([
        rule('/Users/jo/Design/private/**', 'allow'),
        rule('/Users/jo/Design/**', 'allow'),
      ])
    );
    expect(dual.disagreement).toBeNull();
  });

  it('KILL SWITCH: last-match mode computes no shadow at all', () => {
    const onEvaluated = vi.fn();
    const evaluate = createPermissionEvaluator({ mode: 'last-match', observer: { onEvaluated } });
    expect(evaluate(input, disagreeing).effect).toBe('allow');
    expect(onEvaluated).not.toHaveBeenCalled();
  });

  it('an observer that throws cannot fail the call it was observing', () => {
    const evaluate = createPermissionEvaluator({
      mode: 'shadow',
      observer: {
        onDisagreement: () => {
          throw new Error('disk full');
        },
      },
    });
    expect(() => evaluate(input, disagreeing)).not.toThrow();
    expect(evaluate(input, disagreeing).effect).toBe('allow');
  });

  it('the flip returns the shadow verdict, and nothing in the product selects it', () => {
    const evaluate = createPermissionEvaluator({ mode: 'specificity' });
    expect(evaluate(input, disagreeing).effect).toBe('deny');
  });
});

describe('the soak exit bar', () => {
  const report = (
    overrides: Partial<Parameters<typeof permissionShadowReadiness>[0]['report']>
  ) => ({
    decisionsObserved: PERMISSION_SHADOW_SOAK.minimumDecisions,
    disagreements: 0,
    tightened: 0,
    widened: 0,
    unexplainedAllowRegressions: 0,
    byClass: {},
    observationStartedAt: '2026-01-01T00:00:00.000Z',
    corpusClassesExercised: ['a', 'b'],
    ...overrides,
  });
  const now = '2026-02-01T00:00:00.000Z';

  it('is ready only when the window, the count, the corpus and the regressions all pass', () => {
    expect(
      permissionShadowReadiness({ report: report({}), now, corpusClasses: ['a', 'b'] })
    ).toMatchObject({ ready: true, blockers: [] });
  });

  it('names each blocker separately rather than answering "not yet"', () => {
    const readiness = permissionShadowReadiness({
      report: report({
        decisionsObserved: 1,
        unexplainedAllowRegressions: 3,
        observationStartedAt: '2026-01-31T00:00:00.000Z',
      }),
      now,
      corpusClasses: ['a', 'b', 'c'],
    });
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers).toEqual([
      'window_too_short',
      'too_few_decisions',
      'corpus_incomplete',
      'unexplained_allow_regressions',
    ]);
  });

  it('explains the two classes that can only tighten, and holds everything else', () => {
    expect(
      permissionShadowExplained({ class: 'specificity_narrowed', disposition: 'pending' })
    ).toBe(true);
    expect(permissionShadowExplained({ class: 'tie_break_safer', disposition: 'pending' })).toBe(
      true
    );
    expect(
      permissionShadowExplained({ class: 'specificity_widened', disposition: 'pending' })
    ).toBe(false);
    expect(
      permissionShadowExplained({ class: 'specificity_widened', disposition: 'expected' })
    ).toBe(true);
    expect(permissionShadowExplained({ class: 'layer_shift', disposition: 'pending' })).toBe(false);
  });
});
