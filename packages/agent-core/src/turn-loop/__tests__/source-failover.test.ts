// WHEN a rate-limited dispatch may be offered another source (implementation
// plan §3.2-4, §7 W4 acceptance 3). What these tests pin is the NARROWING: this
// layer can only ever refuse more than the recovery policy already did. A
// certainty the retry gate rejected can never become a fallback here, and a port
// that answers "fallback" for a failure this module would not have asked about
// is ignored rather than obeyed — because the bill for widening is a double
// charge on one generation.
import { describe, expect, it, vi } from 'vitest';

import type { RecoveryDecision } from '../recovery-policy.js';
import {
  appendDispatchRef,
  consultSourceFailover,
  sourceFailoverEligibility,
  sourceFailoverLogReason,
} from '../source-failover.js';
import type { ProviderDescriptor, SourceFailoverOutcome, SourceFailoverPort } from '../types.js';

const PINNED: ProviderDescriptor = {
  providerId: 'anthropic',
  modelId: 'claude-sonnet-4-5',
  keyReference: 'keyref-pinned',
  options: {},
};

const FALLBACK: ProviderDescriptor = {
  providerId: 'openai',
  modelId: 'gpt-5',
  keyReference: 'keyref-fallback',
  options: {},
};

function decision(overrides: Partial<RecoveryDecision> = {}): RecoveryDecision {
  return {
    category: 'rate_limit',
    action: 'backoff-with-jitter',
    certainty: 'pre_acceptance',
    billingStatus: 'none',
    delayMs: 500,
    ...overrides,
  };
}

function failure() {
  return {
    runId: 'run-1',
    agentId: 'agent-1',
    attemptId: 'attempt-1',
    attemptNumber: 1,
    stepIndex: 0,
    generation: 0,
    provider: PINNED,
    attempted: [{ providerId: PINNED.providerId, modelId: PINNED.modelId }],
  };
}

function portReturning(outcome: SourceFailoverOutcome): SourceFailoverPort {
  return { onRateLimitedDispatch: vi.fn(async () => outcome) };
}

const FALLBACK_OUTCOME: SourceFailoverOutcome = {
  kind: 'fallback',
  sourceId: 'source-pinned',
  cooldownUntil: '2026-08-21T10:05:00.000Z',
  target: { sourceId: 'source-fallback', provider: FALLBACK },
};

describe('source failover eligibility', () => {
  it('consults on a rate limit that provably generated nothing', () => {
    expect(sourceFailoverEligibility({ decision: decision(), hasPort: true })).toEqual({
      consult: true,
    });
  });

  it('declines without a port, so a composition with no source model is unchanged', () => {
    expect(sourceFailoverEligibility({ decision: decision(), hasPort: false })).toEqual({
      consult: false,
      refusedBecause: 'no_port',
    });
  });

  it.each([
    ['overloaded', 'overloaded'],
    ['timeout', 'timeout'],
    ['auth', 'auth'],
    ['quota_exhausted', 'quota_exhausted'],
    ['context_overflow', 'context_overflow'],
  ] as const)('declines a %s failure — a freeze is for a 429', (_label, category) => {
    expect(sourceFailoverEligibility({ decision: decision({ category }), hasPort: true })).toEqual({
      consult: false,
      refusedBecause: 'not_rate_limited',
    });
  });

  it.each([
    'accepted',
    'partial',
    'unknown',
  ] as const)('declines a %s outcome — a post-acceptance failure NEVER falls back', (certainty) => {
    expect(sourceFailoverEligibility({ decision: decision({ certainty }), hasPort: true })).toEqual(
      { consult: false, refusedBecause: 'outcome_not_safe_to_retry' }
    );
  });

  it('declines an attempt whose spend nobody can account for', () => {
    expect(
      sourceFailoverEligibility({
        decision: decision({ certainty: 'unknown', billingStatus: 'unknown_after_interrupt' }),
        hasPort: true,
      })
    ).toEqual({ consult: false, refusedBecause: 'billing_unknown_after_interrupt' });
  });

  it('declines once the step has spent its attempt budget', () => {
    expect(
      sourceFailoverEligibility({
        decision: decision({ action: 'abort-visible', refusedRetryBecause: 'attempts_exhausted' }),
        hasPort: true,
      })
    ).toEqual({ consult: false, refusedBecause: 'attempts_exhausted' });
  });

  it('CONSULTS when the provider stated a wait too long to sit through', () => {
    // The whole point of a fallback: waiting four hours is not a remedy.
    expect(
      sourceFailoverEligibility({
        decision: decision({
          action: 'abort-visible',
          delayMs: 0,
          refusedRetryBecause: 'wait_too_long',
        }),
        hasPort: true,
      })
    ).toEqual({ consult: true });
  });
});

describe('consulting the source layer', () => {
  it('passes the recovery decision’s own certainty and billing status through', async () => {
    const port = portReturning({ kind: 'not_source_backed' });
    await consultSourceFailover({ port, decision: decision(), failure: failure() });
    expect(port.onRateLimitedDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'rate_limit',
        certainty: 'pre_acceptance',
        billingStatus: 'none',
        provider: PINNED,
      })
    );
  });

  it('returns the rung a legal fallback named', async () => {
    const step = await consultSourceFailover({
      port: portReturning(FALLBACK_OUTCOME),
      decision: decision(),
      failure: failure(),
    });
    expect(step).toEqual({
      kind: 'fallback',
      sourceId: 'source-pinned',
      target: { sourceId: 'source-fallback', provider: FALLBACK },
    });
  });

  it('never reaches the port for a post-acceptance failure', async () => {
    const port = portReturning(FALLBACK_OUTCOME);
    const step = await consultSourceFailover({
      port,
      decision: decision({ certainty: 'accepted' }),
      failure: failure(),
    });
    expect(port.onRateLimitedDispatch).not.toHaveBeenCalled();
    expect(step).toEqual({ kind: 'declined', because: 'outcome_not_safe_to_retry' });
  });

  it('carries a freeze that produced no rung back as `no_fallback`', async () => {
    const outcome: SourceFailoverOutcome = {
      kind: 'frozen',
      sourceId: 'source-pinned',
      cooldownUntil: '2026-08-21T10:05:00.000Z',
      refusedBecause: 'no_chain_declared',
    };
    expect(
      await consultSourceFailover({
        port: portReturning(outcome),
        decision: decision(),
        failure: failure(),
      })
    ).toEqual({ kind: 'no_fallback', outcome });
  });

  it('never throws when the source layer does — the dispatch outcome is unchanged', async () => {
    const port: SourceFailoverPort = {
      onRateLimitedDispatch: async () => {
        throw new Error('database is locked');
      },
    };
    expect(await consultSourceFailover({ port, decision: decision(), failure: failure() })).toEqual(
      { kind: 'no_fallback', outcome: { kind: 'not_source_backed' } }
    );
  });
});

describe('the closed vocabulary a failover is recorded under', () => {
  it.each([
    [
      { kind: 'declined', because: 'not_rate_limited' } as const,
      'source_failover_declined_not_rate_limited',
    ],
    [
      { kind: 'fallback', sourceId: 's', target: { sourceId: 't', provider: FALLBACK } } as const,
      'source_failover_fallback',
    ],
    [
      {
        kind: 'no_fallback',
        outcome: {
          kind: 'frozen',
          sourceId: 's',
          cooldownUntil: null,
          refusedBecause: 'chain_exhausted',
        },
      } as const,
      'source_failover_frozen_chain_exhausted',
    ],
    [
      { kind: 'no_fallback', outcome: { kind: 'not_source_backed' } } as const,
      'source_failover_not_source_backed',
    ],
  ])('names %#', (step, expected) => {
    expect(sourceFailoverLogReason(step)).toBe(expected);
  });
});

describe('the rungs a step has already dispatched against', () => {
  it('records each pair once, oldest first', () => {
    const first = appendDispatchRef([], PINNED);
    const second = appendDispatchRef(first, FALLBACK);
    expect(appendDispatchRef(second, PINNED)).toEqual([
      { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
      { providerId: 'openai', modelId: 'gpt-5' },
    ]);
  });

  it('never mutates the list it was given', () => {
    const first = appendDispatchRef([], PINNED);
    appendDispatchRef(first, FALLBACK);
    expect(first).toHaveLength(1);
  });
});
