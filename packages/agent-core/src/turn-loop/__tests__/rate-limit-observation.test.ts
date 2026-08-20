// The observational middleware (implementation plan §3.2-3, "observe below").
// Two properties matter here: the three provider header dialects all normalize
// to "milliseconds from now", and the middleware NEVER changes what the
// dispatch does — no retry, no delay, no rewritten error.
import { describe, expect, it, vi } from 'vitest';

import {
  createRateLimitObservationMiddleware,
  isEmptyRateLimitObservation,
  type RateLimitObservation,
  readRateLimitHeaders,
} from '../rate-limit-observation.js';

const AT = Date.parse('2026-08-20T12:00:00.000Z');

describe('rate-limit header dialects', () => {
  it('reads OpenAI-compatible duration resets', () => {
    const observed = readRateLimitHeaders(
      {
        'x-ratelimit-limit-requests': '5000',
        'x-ratelimit-remaining-requests': '4999',
        'x-ratelimit-reset-requests': '6m0s',
        'x-ratelimit-limit-tokens': '160000',
        'x-ratelimit-remaining-tokens': '0',
        'x-ratelimit-reset-tokens': '88ms',
      },
      AT
    );
    expect(observed).toEqual({
      observedAt: '2026-08-20T12:00:00.000Z',
      requestLimit: 5000,
      requestsRemaining: 4999,
      requestsResetMs: 360_000,
      tokenLimit: 160000,
      tokensRemaining: 0,
      tokensResetMs: 88,
    });
  });

  it('reads Anthropic absolute-instant resets', () => {
    const observed = readRateLimitHeaders(
      {
        'anthropic-ratelimit-requests-limit': '1000',
        'anthropic-ratelimit-requests-remaining': '0',
        'anthropic-ratelimit-requests-reset': '2026-08-20T12:00:30.000Z',
        'anthropic-ratelimit-tokens-remaining': '12',
      },
      AT
    );
    expect(observed?.requestsResetMs).toBe(30_000);
    expect(observed?.requestsRemaining).toBe(0);
    expect(observed?.tokensRemaining).toBe(12);
  });

  it('reads Retry-After as delta-seconds or as an HTTP-date', () => {
    expect(readRateLimitHeaders({ 'retry-after': '30' }, AT)?.retryAfterMs).toBe(30_000);
    expect(
      readRateLimitHeaders({ 'retry-after': 'Thu, 20 Aug 2026 12:00:45 GMT' }, AT)?.retryAfterMs
    ).toBe(45_000);
  });

  it('is case-insensitive and also accepts a Headers-like bag', () => {
    expect(readRateLimitHeaders({ 'Retry-After': '5' }, AT)?.retryAfterMs).toBe(5_000);
    expect(readRateLimitHeaders(new Headers({ 'retry-after': '5' }), AT)?.retryAfterMs).toBe(5_000);
  });

  it('clamps a window that has already reopened to zero, never negative', () => {
    const observed = readRateLimitHeaders(
      { 'anthropic-ratelimit-requests-reset': '2026-08-20T11:59:00.000Z' },
      AT
    );
    expect(observed?.requestsResetMs).toBe(0);
  });

  it('drops values it cannot trust rather than inventing a number', () => {
    // `-1`/`unlimited` are real provider answers, and a reset a year out is a
    // misparse, not a rate-limit window. A backoff cannot be built on either.
    expect(readRateLimitHeaders({ 'x-ratelimit-remaining-tokens': '-1' }, AT)).toBeUndefined();
    expect(readRateLimitHeaders({ 'x-ratelimit-limit-tokens': 'unlimited' }, AT)).toBeUndefined();
    const faraway = readRateLimitHeaders(
      { 'anthropic-ratelimit-tokens-reset': '2027-08-20T12:00:00.000Z' },
      AT
    );
    expect(faraway?.tokensResetMs).toBe(24 * 60 * 60 * 1000);
  });

  it('reports nothing for a response with no rate-limit headers', () => {
    expect(readRateLimitHeaders({ 'content-type': 'application/json' }, AT)).toBeUndefined();
    expect(readRateLimitHeaders(undefined, AT)).toBeUndefined();
    expect(isEmptyRateLimitObservation({ observedAt: '2026-08-20T12:00:00.000Z' })).toBe(true);
  });
});

describe('the middleware observes and nothing else', () => {
  const streamResult = {
    stream: new ReadableStream(),
    response: { headers: { 'x-ratelimit-remaining-tokens': '42' } },
  };

  it('passes the provider result through untouched', async () => {
    const seen: RateLimitObservation[] = [];
    const middleware = createRateLimitObservationMiddleware(
      (o) => seen.push(o),
      () => AT
    );
    const doStream = vi.fn(async () => streamResult);
    const result = await middleware.wrapStream?.({
      doStream,
      doGenerate: vi.fn(),
      params: {},
      model: {},
    } as never);
    // Exactly one call: the observer is not a retry loop wearing a disguise.
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(result).toBe(streamResult);
    expect(seen).toEqual([{ observedAt: '2026-08-20T12:00:00.000Z', tokensRemaining: 42 }]);
  });

  it('observes a FAILED call and rethrows the original error object', async () => {
    const seen: RateLimitObservation[] = [];
    const middleware = createRateLimitObservationMiddleware(
      (o) => seen.push(o),
      () => AT
    );
    const failure = Object.assign(new Error('rate limited'), {
      statusCode: 429,
      url: 'https://provider.test/v1',
      responseHeaders: { 'retry-after': '7' },
    });
    const doStream = vi.fn(async () => {
      throw failure;
    });
    await expect(
      middleware.wrapStream?.({ doStream, doGenerate: vi.fn(), params: {}, model: {} } as never)
    ).rejects.toBe(failure);
    // Identity, not shape: downstream certainty classification reads this exact
    // object, so wrapping it would erase the pre-acceptance distinction.
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ observedAt: '2026-08-20T12:00:00.000Z', retryAfterMs: 7_000 }]);
  });

  it('cannot fail a dispatch by throwing from the observer', async () => {
    const middleware = createRateLimitObservationMiddleware(
      () => {
        throw new Error('observer exploded');
      },
      () => AT
    );
    const result = await middleware.wrapStream?.({
      doStream: async () => streamResult,
      doGenerate: vi.fn(),
      params: {},
      model: {},
    } as never);
    expect(result).toBe(streamResult);
  });
});
