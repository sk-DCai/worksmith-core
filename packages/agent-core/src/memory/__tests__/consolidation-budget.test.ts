import { describe, expect, it } from 'vitest';

import { createConsolidationBudget, MAX_CONSOLIDATION_FAILURES } from '../consolidation-budget.js';

describe('createConsolidationBudget', () => {
  it('starts open and closes after the cap of consecutive failures', () => {
    const budget = createConsolidationBudget();
    expect(budget.isExhausted()).toBe(false);
    for (let attempt = 0; attempt < MAX_CONSOLIDATION_FAILURES; attempt += 1) {
      expect(budget.isExhausted()).toBe(false);
      budget.record('failed');
    }
    expect(budget.isExhausted()).toBe(true);
    expect(budget.consecutiveFailures()).toBe(MAX_CONSOLIDATION_FAILURES);
  });

  it('resets on any success, so a pass draining a backlog is never stopped by an occasional bad row', () => {
    const budget = createConsolidationBudget();
    budget.record('failed');
    budget.record('failed');
    budget.record('succeeded');
    expect(budget.consecutiveFailures()).toBe(0);
    budget.record('failed');
    budget.record('failed');
    expect(budget.isExhausted()).toBe(false);
  });

  it('never exhausts before the first attempt, whatever cap it is handed', () => {
    // A non-positive cap would silently disable consolidation entirely, which is
    // the opposite of a guard.
    for (const cap of [0, -1, Number.NaN]) {
      const budget = createConsolidationBudget(cap);
      expect(budget.isExhausted(), String(cap)).toBe(false);
      budget.record('failed');
      expect(budget.isExhausted(), String(cap)).toBe(true);
    }
  });
});
