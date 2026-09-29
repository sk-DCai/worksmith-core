// The outer recovery loop's decision function (implementation plan §3.2-3, §7
// W0b item 9). What these tests pin is not "429 means back off" — it is that a
// category NEVER authorizes a retry on its own. Both gates have to agree:
// `isSafeToRetry(certainty)` and a billing status that is not
// `unknown_after_interrupt`. Hermes lost exactly that and turned one 429 into
// nine billed provider calls per turn.
import { describe, expect, it } from 'vitest';

import { ModelDispatchError, ModelStreamStallError } from '../model-dispatch-error.js';
import type { RateLimitObservation } from '../rate-limit-observation.js';
import {
  BASE_BACKOFF_MS,
  backoffDelayMs,
  type ClassifyRecoveryInput,
  classifyRecovery,
  MAX_AUTOMATIC_WAIT_MS,
  type RecoveryCategory,
} from '../recovery-policy.js';

/** The structural shape `pre-acceptance-rejection.ts` recognizes: status + url. */
function apiError(statusCode: number, extras: Readonly<Record<string, unknown>> = {}): Error {
  return Object.assign(new Error(`provider returned ${statusCode}`), {
    name: 'AI_APICallError',
    statusCode,
    url: 'https://provider.test/v1/messages',
    ...extras,
  });
}

function decide(overrides: Partial<ClassifyRecoveryInput> & { cause: unknown }) {
  return classifyRecovery({
    attemptNumber: 1,
    maxAttempts: 3,
    random: () => 1,
    ...overrides,
  });
}

describe('recovery classification', () => {
  const cases: ReadonlyArray<readonly [string, unknown, RecoveryCategory]> = [
    ['429', apiError(429), 'rate_limit'],
    ['503', apiError(503), 'overloaded'],
    ['529 (Anthropic overloaded)', apiError(529), 'overloaded'],
    ['401', apiError(401), 'auth'],
    ['403', apiError(403), 'auth'],
    ['402', apiError(402), 'quota_exhausted'],
    ['408', apiError(408), 'timeout'],
    ['413', apiError(413), 'context_overflow'],
    ['400', apiError(400), 'invalid_request'],
    ['404', apiError(404), 'invalid_request'],
    ['500', apiError(500), 'provider_bug'],
    ['502', apiError(502), 'provider_bug'],
  ];

  for (const [label, cause, category] of cases) {
    it(`names a ${label} response ${category}`, () => {
      expect(decide({ cause }).category).toBe(category);
    });
  }

  it('reads a provider error code where the status alone is ambiguous', () => {
    // Every one of these is a 400 on some provider. The status cannot separate
    // them; the code can, which is the whole reason the allowlist exists.
    const overflow = apiError(400, { data: { error: { code: 'context_length_exceeded' } } });
    const quota = apiError(400, { data: { error: { type: 'insufficient_quota' } } });
    const filtered = apiError(400, { data: { error: { code: 'content_policy_violation' } } });
    expect(decide({ cause: overflow }).category).toBe('context_overflow');
    expect(decide({ cause: quota }).category).toBe('quota_exhausted');
    expect(decide({ cause: filtered }).category).toBe('content_filter');
  });

  it('reads the error code out of an unparsed response body too', () => {
    const cause = apiError(400, {
      responseBody: JSON.stringify({ error: { type: 'prompt_too_long' } }),
    });
    expect(decide({ cause }).category).toBe('context_overflow');
  });

  it('names a transport failure with no HTTP answer network', () => {
    const cause = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    });
    expect(decide({ cause }).category).toBe('network');
  });

  it('names a stalled stream timeout and a user abort cancelled', () => {
    expect(decide({ cause: new ModelStreamStallError(1000) }).category).toBe('timeout');
    const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
    expect(decide({ cause: aborted }).category).toBe('cancelled');
  });

  it('falls back to unknown rather than guessing', () => {
    expect(decide({ cause: new Error('something went sideways') }).category).toBe('unknown');
  });

  it('keeps the vocabulary between 10 and 12 categories', () => {
    // Deliberately smaller than Hermes' 23-value FailoverReason: a category we
    // cannot act on differently is a category that drifts out of date.
    const named: ReadonlySet<RecoveryCategory> = new Set([
      'rate_limit',
      'overloaded',
      'auth',
      'quota_exhausted',
      'network',
      'timeout',
      'invalid_request',
      'context_overflow',
      'content_filter',
      'provider_bug',
      'cancelled',
      'unknown',
    ]);
    expect(named.size).toBeGreaterThanOrEqual(10);
    expect(named.size).toBeLessThanOrEqual(12);
  });
});

describe('the two retry gates', () => {
  it('backs off a 429 that provably never reached generation', () => {
    const decision = decide({ cause: apiError(429) });
    expect(decision.certainty).toBe('pre_acceptance');
    expect(decision.billingStatus).toBe('none');
    expect(decision.action).toBe('backoff-with-jitter');
  });

  it('refuses to retry the SAME 429 once model content has streamed', () => {
    // The status code did not change; what changed is that a generation exists
    // whose billing we cannot account for. A mid-stream 429 is not retryable.
    const decision = decide({ cause: apiError(429), modelContentStreamed: true });
    expect(decision.category).toBe('rate_limit');
    expect(decision.certainty).toBe('unknown');
    expect(decision.action).toBe('abort-visible');
    expect(decision.refusedRetryBecause).toBe('billing_unknown_after_interrupt');
  });

  it('never redispatches an attempt billed unknown_after_interrupt', () => {
    // Even with a certainty `isSafeToRetry` admits: an attempt whose spend
    // nobody can account for is surfaced, not repeated.
    const cause = new ModelDispatchError('provider_idempotent', 'interrupted', apiError(429), {
      status: 'unknown_after_interrupt',
    });
    const decision = decide({ cause });
    expect(decision.action).toBe('abort-visible');
    expect(decision.refusedRetryBecause).toBe('billing_unknown_after_interrupt');
  });

  it('refuses to retry an unsafe certainty even on a retryable category', () => {
    const cause = new ModelDispatchError('partial', 'stream died', apiError(503), {
      status: 'none',
    });
    const decision = decide({ cause });
    expect(decision.category).toBe('overloaded');
    expect(decision.action).toBe('abort-visible');
    expect(decision.refusedRetryBecause).toBe('outcome_not_safe_to_retry');
  });

  it('stops at the attempt budget instead of looping', () => {
    const decision = decide({ cause: apiError(429), attemptNumber: 3, maxAttempts: 3 });
    expect(decision.action).toBe('abort-visible');
    expect(decision.refusedRetryBecause).toBe('attempts_exhausted');
  });

  it('will not automatically retry a stalled stream', () => {
    // A watchdog fire proves the stream never completed, but not that the
    // provider did not bill for it.
    const decision = decide({ cause: new ModelStreamStallError(1000) });
    expect(decision.action).toBe('abort-visible');
  });

  it('never retries a credential lease the host refused outright (LONG-TOOL-1)', () => {
    // The desktop's `CredentialUnavailableDispatchError`, matched by shape: a
    // refused lease is not a network blip, and the same claim is refused again.
    const refusal = Object.assign(new Error('The model credential is currently unavailable.'), {
      name: 'CredentialUnavailableDispatchError',
      reason: 'missing',
      retryable: false,
    });
    const decision = decide({
      cause: new ModelDispatchError('pre_acceptance', 'model resolution failed', refusal),
    });
    expect(decision.category).toBe('auth');
    expect(decision.action).toBe('abort-visible');
  });

  it('still backs off a credential the host says is only briefly unavailable', () => {
    const transient = Object.assign(new Error('The model credential is currently unavailable.'), {
      name: 'CredentialUnavailableDispatchError',
      reason: 'transient',
      retryable: true,
    });
    const decision = decide({
      cause: new ModelDispatchError('pre_acceptance', 'model resolution failed', transient),
    });
    expect(decision.action).toBe('backoff-with-jitter');
  });

  it('classifies an oversized request as compress rather than retry', () => {
    // Deferred wiring (W1): retrying an oversized prompt unchanged just burns
    // another attempt, so today it is classified and surfaced, not repeated.
    const decision = decide({ cause: apiError(413) });
    expect(decision.action).toBe('compress');
    expect(decision.delayMs).toBe(0);
  });
});

describe('backoff', () => {
  const base = { cause: apiError(429), maxAttempts: 5 } as const;

  it('is full jitter over a capped exponential curve', () => {
    expect(backoffDelayMs({ ...base, attemptNumber: 1, random: () => 1 })).toBe(BASE_BACKOFF_MS);
    expect(backoffDelayMs({ ...base, attemptNumber: 3, random: () => 1 })).toBe(
      BASE_BACKOFF_MS * 4
    );
    // Full jitter means a retry may fire immediately — that is the point: a
    // deterministic backoff marches a workspace's correlated runs into the next
    // provider wall together.
    expect(backoffDelayMs({ ...base, attemptNumber: 3, random: () => 0 })).toBe(0);
  });

  it('treats the provider-stated wait as a floor, never a replacement', () => {
    const observation: RateLimitObservation = {
      observedAt: '2026-08-20T00:00:00.000Z',
      retryAfterMs: 4_000,
    };
    const delay = backoffDelayMs({ ...base, attemptNumber: 1, observation, random: () => 0 });
    expect(delay).toBe(4_000);
    const jittered = backoffDelayMs({ ...base, attemptNumber: 1, observation, random: () => 1 });
    expect(jittered).toBe(4_000 + BASE_BACKOFF_MS);
  });

  it('uses an exhausted window reset when there is no Retry-After', () => {
    const observation: RateLimitObservation = {
      observedAt: '2026-08-20T00:00:00.000Z',
      tokensRemaining: 0,
      tokensResetMs: 9_000,
    };
    expect(backoffDelayMs({ ...base, attemptNumber: 1, observation, random: () => 0 })).toBe(9_000);
  });

  it('ignores a window reset while headroom remains', () => {
    const observation: RateLimitObservation = {
      observedAt: '2026-08-20T00:00:00.000Z',
      tokensRemaining: 5_000,
      tokensResetMs: 9_000,
    };
    expect(backoffDelayMs({ ...base, attemptNumber: 1, observation, random: () => 0 })).toBe(0);
  });

  it('surfaces rather than sits through a wait nobody would accept', () => {
    const observation: RateLimitObservation = {
      observedAt: '2026-08-20T00:00:00.000Z',
      retryAfterMs: MAX_AUTOMATIC_WAIT_MS + 1,
    };
    const decision = decide({ cause: apiError(429), observation, random: () => 0 });
    expect(decision.action).toBe('abort-visible');
    expect(decision.refusedRetryBecause).toBe('wait_too_long');
  });
});
