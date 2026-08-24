// The corpus, run. Three assertions per case (both evaluators and the dual
// classifier), plus the coverage guard that makes the corpus a contract instead
// of a folder of examples.

import { describe, expect, it } from 'vitest';
import { evaluatePermission } from '../evaluate-permission.js';
import { evaluatePermissionBySpecificity } from '../evaluate-specificity.js';
import { evaluateDual } from '../shadow-eval.js';
import { GOLDEN_CORPUS, GOLDEN_RULE_CLASSES } from './fixtures/golden-corpus.js';

describe('golden corpus', () => {
  it('covers every declared rule class', () => {
    const covered = new Set(GOLDEN_CORPUS.map((entry) => entry.ruleClass));
    expect([...GOLDEN_RULE_CLASSES].filter((entry) => !covered.has(entry))).toEqual([]);
  });

  it('gives every case a distinct id', () => {
    const ids = GOLDEN_CORPUS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  for (const entry of GOLDEN_CORPUS) {
    describe(`${entry.ruleClass} / ${entry.id}`, () => {
      it(`last match answers ${entry.lastMatch}`, () => {
        expect(evaluatePermission(entry.input, entry.ruleset).effect).toBe(entry.lastMatch);
      });

      it(`specificity answers ${entry.specificity}`, () => {
        expect(evaluatePermissionBySpecificity(entry.input, entry.ruleset).effect).toBe(
          entry.specificity
        );
      });

      it('dual evaluation reports the pair and enforces the production half', () => {
        const dual = evaluateDual(entry.input, entry.ruleset);
        expect(dual.production.effect).toBe(entry.lastMatch);
        expect(dual.shadow.effect).toBe(entry.specificity);
        expect(dual.disagreement === null).toBe(entry.lastMatch === entry.specificity);
      });
    });
  }

  /**
   * Neither evaluator may ever answer a hardline-covered call with anything but
   * `deny`. Asserted over the WHOLE corpus rather than in the one case that has
   * a blocklist: a hardline pattern is bolted onto every ruleset here and the
   * answer must collapse to deny for all of them, whatever the rest of the
   * ruleset says.
   */
  it('specificity can never allow a hardline-denied action', () => {
    for (const entry of GOLDEN_CORPUS) {
      const hardlined = {
        ...entry.ruleset,
        hardlineBlocklist: [
          ...entry.ruleset.hardlineBlocklist,
          {
            permission: entry.input.permission,
            pattern: entry.input.target,
            action: 'deny' as const,
          },
        ],
      };
      expect(evaluatePermissionBySpecificity(entry.input, hardlined), entry.id).toMatchObject({
        effect: 'deny',
        matchedLayer: 'hardline',
      });
      expect(evaluatePermission(entry.input, hardlined), entry.id).toMatchObject({
        effect: 'deny',
        matchedLayer: 'hardline',
      });
    }
  });

  /**
   * The direction that matters. Specificity may only ever open something where a
   * MORE SPECIFIC rule says so — never by a tie break, never by picking a
   * broader rule. Asserted as a property over the corpus: every case where the
   * shadow is more permissive must classify as `specificity_widened`, which is
   * the one class the soak holds for review.
   */
  it('never widens except through a strictly more specific rule', () => {
    const strictness = { deny: 2, ask: 1, allow: 0 } as const;
    for (const entry of GOLDEN_CORPUS) {
      const dual = evaluateDual(entry.input, entry.ruleset);
      if (dual.disagreement === null) continue;
      if (strictness[dual.shadow.effect] < strictness[dual.production.effect]) {
        expect(dual.disagreement.direction, entry.id).toBe('widened');
        expect(dual.disagreement.class, entry.id).toBe('specificity_widened');
      }
    }
  });
});
