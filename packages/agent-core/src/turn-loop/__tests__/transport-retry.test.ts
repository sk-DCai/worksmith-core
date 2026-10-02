import { describe, expect, it } from 'vitest';
import {
  ATTENDED_TRANSPORT_RETRY_BUDGET_MS,
  BACKGROUND_TRANSPORT_RETRY_BUDGET_MS,
  createTransportRetry,
  isRetryableTransportFailure,
  type TransportFailure,
  transportRetryBudgetMs,
} from '../transport-retry.js';

const reset = () =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
  });
const connectTimeout = () =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
  });
const http = (statusCode: number, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`HTTP ${statusCode}`), { statusCode, url: 'https://x.test', ...extra });
const failure = (
  cause: unknown,
  overrides: Partial<{ providerId: string; streamed: boolean; dispatched: boolean }> = {}
) => ({
  cause,
  providerId: overrides.providerId ?? 'bedrock',
  modelContentStreamed: overrides.streamed ?? false,
  toolCallDispatched: overrides.dispatched ?? false,
});

describe('which failures a transport retry may resend (L1-7b)', () => {
  it.each<readonly [string, unknown]>([
    ['a reset connection', reset()],
    ['an undici connect timeout', connectTimeout()],
    ...[
      'ECONNREFUSED',
      'ETIMEDOUT',
      'EPIPE',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ENETUNREACH',
      'EHOSTUNREACH',
      'ECONNABORTED',
    ].map(
      (code) =>
        [
          `a network ${code}`,
          Object.assign(new TypeError('fetch failed'), { cause: { code } }),
        ] as const
    ),
    ['a 500', http(500)],
    ['a 503', http(503)],
    ['a 429', http(429)],
    ['a 408', http(408)],
  ])('resends %s on an own-key route', (_label, cause) => {
    expect(isRetryableTransportFailure(failure(cause))).toBe(true);
  });

  it.each<readonly [string, TransportFailure]>([
    ['the managed route', failure(reset(), { providerId: 'worksmith-managed' })],
    ['another own-key provider', failure(reset(), { providerId: 'openai' })],
    [
      'a cut after model output started once a tool call was dispatched',
      failure(reset(), { streamed: true, dispatched: true }),
    ],
    [
      'a cut after model output started on the managed route',
      failure(reset(), { providerId: 'worksmith-managed', streamed: true }),
    ],
    ['a 400', failure(http(400))],
    ['a 401', failure(http(401))],
    [
      'a 429 that says the account is out of credit',
      failure(http(429, { data: { error: { code: 'insufficient_quota' } } })),
    ],
    ['an error with no transport code', failure(new Error('boom'))],
    // CL-364: a local failure is not the network, and retrying it cannot help.
    ...['EACCES', 'ENOENT', 'EMFILE', 'EPERM'].map(
      (code) =>
        [
          `a local ${code}`,
          failure(Object.assign(new TypeError('fetch failed'), { cause: { code } })),
        ] as const
    ),
  ])('never resends %s', (_label, input) => {
    expect(isRetryableTransportFailure(input)).toBe(false);
  });

  // L1-7c: streamed words and an undispatched tool-call part are safe to re-ask.
  it('resends a cut after model output started when no tool call was dispatched', () => {
    expect(isRetryableTransportFailure(failure(reset(), { streamed: true }))).toBe(true);
    expect(isRetryableTransportFailure(failure(http(503), { streamed: true }))).toBe(true);
  });

  it('keeps the before-first-byte rule as it was, whatever ran before the dispatch', () => {
    expect(isRetryableTransportFailure(failure(reset(), { dispatched: true }))).toBe(true);
  });

  it('resends on a local model too', () => {
    expect(isRetryableTransportFailure(failure(reset(), { providerId: 'ollama' }))).toBe(true);
  });
});

describe('the transport retry budget (L1-7b)', () => {
  it('gives attended runs 2 minutes and background runs 30', () => {
    expect(transportRetryBudgetMs('interactive')).toBe(ATTENDED_TRANSPORT_RETRY_BUDGET_MS);
    expect(transportRetryBudgetMs('background')).toBe(BACKGROUND_TRANSPORT_RETRY_BUDGET_MS);
    expect(ATTENDED_TRANSPORT_RETRY_BUDGET_MS).toBe(120_000);
    expect(BACKGROUND_TRANSPORT_RETRY_BUDGET_MS).toBe(1_800_000);
  });

  it('keeps retrying inside the budget, then stops', () => {
    let clock = 0;
    const retry = createTransportRetry({ budgetMs: 120_000, now: () => clock, random: () => 1 });
    const delays: number[] = [];
    for (;;) {
      const decision = retry.next(failure(reset()));
      if (decision.kind !== 'retry') {
        expect(decision.kind).toBe('exhausted');
        break;
      }
      delays.push(decision.delayMs);
      clock += decision.delayMs;
    }
    expect(delays.slice(0, 3)).toEqual([500, 1_000, 2_000]);
    expect(Math.max(...delays)).toBeLessThanOrEqual(60_000);
    expect(clock).toBeLessThanOrEqual(120_000);
  });

  it('waits at least as long as Retry-After says', () => {
    const retry = createTransportRetry({ budgetMs: 120_000, now: () => 0, random: () => 0 });
    expect(retry.next(failure(http(503, { responseHeaders: { 'retry-after': '7' } })))).toEqual({
      kind: 'retry',
      delayMs: 7_000,
    });
  });

  it('stops when the provider asks for a wait longer than a minute', () => {
    const retry = createTransportRetry({ budgetMs: 1_800_000, now: () => 0, random: () => 0 });
    expect(retry.next(failure(http(429, { responseHeaders: { 'retry-after': '120' } })))).toEqual({
      kind: 'exhausted',
    });
  });

  it('leaves anything that is not a transport failure to the normal recovery path', () => {
    const retry = createTransportRetry({ budgetMs: 120_000, now: () => 0 });
    expect(retry.next(failure(http(400)))).toEqual({ kind: 'not_transport' });
  });
});

describe('asking the source layer before a re-send (BEDROCK-FAILOVER-1)', () => {
  it('asks once per provider and model pair while the retry would re-send', () => {
    const retry = createTransportRetry({ budgetMs: 120_000, now: () => 0 });
    expect(retry.askSourceFirst(failure(http(429)), 'opus')).toBe(true);
    retry.sourceAsked(failure(http(429)), 'opus');
    expect(retry.askSourceFirst(failure(http(429)), 'opus')).toBe(false);
    // Another model on the same provider is another pair.
    expect(retry.askSourceFirst(failure(http(429)), 'sol')).toBe(true);
  });

  it('always asks about a failure the retry would not re-send', () => {
    const retry = createTransportRetry({ budgetMs: 120_000, now: () => 0 });
    retry.sourceAsked(failure(http(429), { providerId: 'anthropic' }), 'opus');
    expect(retry.askSourceFirst(failure(http(429), { providerId: 'anthropic' }), 'opus')).toBe(
      true
    );
  });
});
