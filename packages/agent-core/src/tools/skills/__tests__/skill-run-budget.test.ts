import { SKILL_LOADING_LIMITS } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { createSkillRunBudgetLedger } from '../skill-run-budget.js';

const run = { runId: 'runtime-run-1', agentId: 'agent-1' };

describe('process-local skill character budget', () => {
  it('counts all reads in one trusted run, enforces ownership and preserves a pause', () => {
    const ledger = createSkillRunBudgetLedger({ placed: 11, read: 11 });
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
    const firstProcess = createSkillRunBudgetLedger({ placed: 11, read: 11 });
    expect(firstProcess.reserve(run, 11)).toMatchObject({ ok: true, loadedThisTurn: 11 });
    const restartedProcess = createSkillRunBudgetLedger({ placed: 11, read: 11 });
    expect(restartedProcess.reserve(run, 11)).toMatchObject({ ok: true, loadedThisTurn: 11 });
    expect(firstProcess.reserve(run, 1)).toMatchObject({
      ok: false,
      reason: 'over-budget',
    });
    firstProcess.release(run.runId);
    expect(firstProcess.reserve(run, 11)).toMatchObject({ ok: true, loadedThisTurn: 11 });
  });

  it('remembers a whole body only for its run, agent and exact hash', () => {
    const ledger = createSkillRunBudgetLedger({ placed: 11, read: 11 });
    const body = { id: 'worksmith:planning', contentHash: `sha256:${'a'.repeat(64)}` };
    expect(ledger.reserve(run, 6, body)).toMatchObject({ ok: true, loadedThisTurn: 6 });
    expect(ledger.hasInFull(run, body)).toBe(true);
    expect(ledger.hasInFull(run, { ...body, contentHash: `sha256:${'b'.repeat(64)}` })).toBe(false);
    expect(ledger.hasInFull({ ...run, agentId: 'agent-2' }, body)).toBe(false);
    expect(ledger.hasInFull({ ...run, runId: 'runtime-run-2' }, body)).toBe(false);
    ledger.release(run.runId);
    expect(ledger.hasInFull(run, body)).toBe(false);
  });

  it('keeps what is placed in instructions and what is read on demand in separate lanes', () => {
    const ledger = createSkillRunBudgetLedger({ placed: 11, read: 20 });
    expect(ledger.reserve(run, 6)).toEqual({ ok: true, budget: 11, loadedThisTurn: 6 });
    expect(ledger.reserveRead(run, 15)).toEqual({ ok: true, budget: 20, loadedThisTurn: 15 });
    // Reading on demand never eats into the instructions bound, and the reverse.
    expect(ledger.reserve(run, 5)).toEqual({ ok: true, budget: 11, loadedThisTurn: 11 });
    expect(ledger.reserve(run, 1)).toMatchObject({ ok: false, reason: 'over-budget', budget: 11 });
    expect(ledger.reserveRead(run, 5)).toEqual({ ok: true, budget: 20, loadedThisTurn: 20 });
    expect(ledger.reserveRead(run, 1)).toEqual({
      ok: false,
      reason: 'over-budget',
      budget: 20,
      loadedThisTurn: 20,
    });
    // One owner per run across both lanes, and one release clears both.
    expect(ledger.reserveRead({ ...run, agentId: 'agent-2' }, 0)).toMatchObject({
      ok: false,
      reason: 'identity-unavailable',
    });
    ledger.release(run.runId);
    expect(ledger.reserve(run, 0)).toMatchObject({ ok: true, loadedThisTurn: 0 });
    expect(ledger.reserveRead(run, 0)).toMatchObject({ ok: true, loadedThisTurn: 0 });
  });

  it('defaults to the shared protocol limits: 11,000 placed and 64,000 read per run', () => {
    const ledger = createSkillRunBudgetLedger();
    expect(ledger.reserve(run, 0)).toMatchObject({ budget: SKILL_LOADING_LIMITS.totalBodyChars });
    expect(ledger.reserveRead(run, 0)).toMatchObject({ budget: SKILL_LOADING_LIMITS.readChars });
    expect([SKILL_LOADING_LIMITS.totalBodyChars, SKILL_LOADING_LIMITS.readChars]).toEqual([
      11_000, 64_000,
    ]);
  });
});
