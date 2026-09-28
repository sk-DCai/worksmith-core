import { describe, expect, it } from 'vitest';
import { createSkillRunBudgetLedger } from '../skill-run-budget.js';

const run = { runId: 'runtime-run-1', agentId: 'agent-1' };

describe('process-local skill character budget', () => {
  it('counts all reads in one trusted run, enforces ownership and preserves a pause', () => {
    const ledger = createSkillRunBudgetLedger(11);
    expect(ledger.reserve(run, 6)).toEqual({ ok: true, budget: 11, loadedThisTurn: 6 });
    expect(ledger.reserve(run, 5)).toEqual({ ok: true, budget: 11, loadedThisTurn: 11 });
    expect(ledger.reserve(run, 1)).toEqual({
      ok: false,
      reason: 'over-budget',
      budget: 11,
      loadedThisTurn: 11,
    });
    expect(ledger.reserve({ ...run, agentId: 'agent-2' }, 0)).toMatchObject({
      ok: false,
      reason: 'identity-unavailable',
    });
    expect(ledger.reserve({ agentId: 'agent-1' }, 1)).toMatchObject({
      ok: false,
      reason: 'identity-unavailable',
    });
    // A pause or approval has no API that clears the live run's count.
    expect(ledger.reserve(run, 0)).toEqual({ ok: true, budget: 11, loadedThisTurn: 11 });
  });

  it('releases only a confirmed terminal and begins fresh in a new process', () => {
    const firstProcess = createSkillRunBudgetLedger(11);
    expect(firstProcess.reserve(run, 11)).toMatchObject({ ok: true, loadedThisTurn: 11 });
    const restartedProcess = createSkillRunBudgetLedger(11);
    expect(restartedProcess.reserve(run, 11)).toMatchObject({ ok: true, loadedThisTurn: 11 });
    expect(firstProcess.reserve(run, 1)).toMatchObject({
      ok: false,
      reason: 'over-budget',
    });
    firstProcess.release(run.runId);
    expect(firstProcess.reserve(run, 11)).toMatchObject({ ok: true, loadedThisTurn: 11 });
  });

  it('remembers a whole body only for its run, agent and exact hash', () => {
    const ledger = createSkillRunBudgetLedger(11);
    const body = { id: 'worksmith:planning', contentHash: `sha256:${'a'.repeat(64)}` };
    expect(ledger.reserve(run, 6, body)).toMatchObject({ ok: true, loadedThisTurn: 6 });
    expect(ledger.hasInFull(run, body)).toBe(true);
    expect(ledger.hasInFull(run, { ...body, contentHash: `sha256:${'b'.repeat(64)}` })).toBe(false);
    expect(ledger.hasInFull({ ...run, agentId: 'agent-2' }, body)).toBe(false);
    expect(ledger.hasInFull({ ...run, runId: 'runtime-run-2' }, body)).toBe(false);
    ledger.release(run.runId);
    expect(ledger.hasInFull(run, body)).toBe(false);
  });
});
