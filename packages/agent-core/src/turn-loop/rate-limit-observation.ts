/**
 * The rate-limit OBSERVER: language-model middleware that reads a provider's
 * `x-ratelimit-*` / `Retry-After` response headers and does nothing else.
 *
 * WHY MIDDLEWARE, AND WHY ONLY THIS. The implementation plan's layering is
 * "observe below, decide above" (§3.2-3). Middleware sits underneath
 * `maxRetries: 0` — a retry taken here mints no durable attempt, no billing
 * row, and erases the `ModelDispatchError` certainty distinction the whole
 * never-double-bill property rests on. Hermes lost exactly that property and
 * turned one 429 into nine billed calls per turn (3 SDK retries x 3 of their
 * own). So this file is allowed to LOOK at the response and is allowed to do
 * nothing about it: no retry, no delay, no error rewriting. The decision lives
 * at the attempt boundary, in {@link ./recovery-policy.js}.
 *
 * WHAT IT CAPTURES, AND WHAT IT REFUSES TO. Only NUMBERS parsed out of a known
 * set of rate-limit header names, never the raw header map. Response headers
 * routinely carry `set-cookie`, request ids and authorization echoes; the
 * attempt row is durable and rendered, so an "observability" field that stored
 * whatever the provider sent would be a credential leak with a friendly name.
 * (The durable sanitizer already drops keys called `headers`/`responseHeaders`
 * for that reason — this module is the narrow, typed way past it.)
 *
 * The three header dialects in our provider set are all handled here because
 * they disagree on both spelling and units:
 *  - OpenAI-compatible: `x-ratelimit-remaining-tokens`, and resets expressed as
 *    a DURATION string (`6m0s`, `88ms`);
 *  - Anthropic: `anthropic-ratelimit-tokens-remaining`, and resets expressed as
 *    an absolute RFC3339 INSTANT;
 *  - the generic `retry-after`, which is either delta-seconds or an HTTP-date.
 * Every one of them is normalized to "milliseconds from now", so a consumer
 * never has to know which provider answered.
 */

import type { LanguageModelMiddleware } from 'ai';

/**
 * What one provider response said about our remaining headroom. Every field is
 * optional because every provider omits a different subset, and absent is
 * meaningfully different from zero.
 */
export interface RateLimitObservation {
  /** When the response was seen, ISO-8601. Anchors the relative fields below. */
  readonly observedAt: string;
  /** `Retry-After`, normalized to milliseconds from {@link observedAt}. */
  readonly retryAfterMs?: number;
  readonly requestLimit?: number;
  readonly requestsRemaining?: number;
  /** Milliseconds from {@link observedAt} until the request window refills. */
  readonly requestsResetMs?: number;
  readonly tokenLimit?: number;
  readonly tokensRemaining?: number;
  /** Milliseconds from {@link observedAt} until the token window refills. */
  readonly tokensResetMs?: number;
}

/** Nothing useful was in the headers. Distinguishes "empty" from "not looked at". */
export function isEmptyRateLimitObservation(observation: RateLimitObservation): boolean {
  return (
    observation.retryAfterMs === undefined &&
    observation.requestLimit === undefined &&
    observation.requestsRemaining === undefined &&
    observation.requestsResetMs === undefined &&
    observation.tokenLimit === undefined &&
    observation.tokensRemaining === undefined &&
    observation.tokensResetMs === undefined
  );
}

/**
 * A reset further out than this is not a rate-limit window, it is a misparse (a
 * clock skew, an epoch read as milliseconds, a date from another year). Clamped
 * rather than trusted: the value's only consumer is a backoff delay, and an
 * unbounded one is a hung run.
 */
const MAX_RESET_MS = 24 * 60 * 60 * 1000;

/** OpenAI-style duration strings: `1s`, `6m0s`, `88ms`, `1h2m3.5s`. */
const DURATION_PATTERN = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?$/u;
const MILLISECOND_PATTERN = /^(\d+(?:\.\d+)?)ms$/u;

/**
 * Build the observing middleware.
 *
 * `observe` is called at most once per provider call, with whatever the
 * response headers carried. It is called for a FAILED call too — a 429's
 * headers are the ones that actually matter — and any error it throws is
 * swallowed, because an observer must never be able to fail a dispatch.
 */
export function createRateLimitObservationMiddleware(
  observe: (observation: RateLimitObservation) => void,
  now: () => number = Date.now
): LanguageModelMiddleware {
  const report = (headers: unknown, at: number): void => {
    const observation = readRateLimitHeaders(headers, at);
    if (observation === undefined) return;
    try {
      observe(observation);
    } catch {
      // An observer is observational. It does not get to fail the attempt.
    }
  };
  const around = async <TResult extends { readonly response?: { readonly headers?: unknown } }>(
    call: () => PromiseLike<TResult>
  ): Promise<TResult> => {
    try {
      const result = await call();
      report(result.response?.headers, now());
      return result;
    } catch (cause) {
      report(responseHeadersFromError(cause), now());
      // Rethrown untouched. The certainty/billing classification downstream
      // reads this exact object; wrapping it would erase the distinction.
      throw cause;
    }
  };
  return {
    specificationVersion: 'v4',
    wrapStream: ({ doStream }) => around(doStream),
    wrapGenerate: ({ doGenerate }) => around(doGenerate),
  };
}

/**
 * The AI SDK's `APICallError` carries the failed response's headers on
 * `responseHeaders`. Read structurally down the cause chain: the provider
 * packages are duplicated across the workspace module graph, so `instanceof` is
 * not safe here (the same reason `pre-acceptance-rejection.ts` gives).
 */
function responseHeadersFromError(cause: unknown): unknown {
  let current = cause;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const candidate = current as { readonly responseHeaders?: unknown; readonly cause?: unknown };
    if (candidate.responseHeaders !== undefined) return candidate.responseHeaders;
    current = candidate.cause;
  }
  return undefined;
}

/**
 * Parse a header bag into the normalized observation, or `undefined` when the
 * bag is unreadable. Accepts a plain record or anything `Headers`-like, since
 * the provider spec types the value loosely.
 */
export function readRateLimitHeaders(
  headers: unknown,
  at: number = Date.now()
): RateLimitObservation | undefined {
  const read = headerReader(headers);
  if (read === undefined) return undefined;
  const observedAt = new Date(at).toISOString();
  return stripUndefined({
    observedAt,
    retryAfterMs: instantOrDelta(read('retry-after'), at),
    requestLimit: count(
      read('x-ratelimit-limit-requests') ?? read('anthropic-ratelimit-requests-limit')
    ),
    requestsRemaining: count(
      read('x-ratelimit-remaining-requests') ?? read('anthropic-ratelimit-requests-remaining')
    ),
    requestsResetMs: resetMs(
      read('x-ratelimit-reset-requests') ?? read('anthropic-ratelimit-requests-reset'),
      at
    ),
    tokenLimit: count(read('x-ratelimit-limit-tokens') ?? read('anthropic-ratelimit-tokens-limit')),
    tokensRemaining: count(
      read('x-ratelimit-remaining-tokens') ?? read('anthropic-ratelimit-tokens-remaining')
    ),
    tokensResetMs: resetMs(
      read('x-ratelimit-reset-tokens') ?? read('anthropic-ratelimit-tokens-reset'),
      at
    ),
  });
}

type HeaderReader = (name: string) => string | undefined;

function headerReader(headers: unknown): HeaderReader | undefined {
  if (headers === null || typeof headers !== 'object') return undefined;
  const getter = (headers as { readonly get?: unknown }).get;
  if (typeof getter === 'function') {
    return (name) => {
      try {
        const value = (getter as (key: string) => unknown).call(headers, name);
        return typeof value === 'string' ? value : undefined;
      } catch {
        return undefined;
      }
    };
  }
  // Header names are case-insensitive and providers are inconsistent about it.
  const lowered = new Map<string, string>();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === 'string') lowered.set(key.toLowerCase(), value);
  }
  return (name) => lowered.get(name);
}

function stripUndefined(observation: RateLimitObservation): RateLimitObservation | undefined {
  const entries = Object.entries(observation).filter(([, value]) => value !== undefined);
  const compact = Object.fromEntries(entries) as RateLimitObservation;
  return isEmptyRateLimitObservation(compact) ? undefined : compact;
}

/** A whole, sane count. Providers send `-1` and `unlimited`; neither is a number here. */
function count(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

/**
 * `Retry-After` is EITHER delta-seconds OR an HTTP-date (RFC 9110 §10.2.3), and
 * providers use both. Try the number first: `Number('Wed, …')` is NaN, so the
 * order costs nothing and the ambiguity never bites.
 */
function instantOrDelta(raw: string | undefined, at: number): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return clampMs(seconds * 1000);
  return absoluteMs(trimmed, at);
}

/**
 * A reset field is a DURATION for OpenAI-compatible providers and an INSTANT
 * for Anthropic. Both normalize to "milliseconds from now".
 */
function resetMs(raw: string | undefined, at: number): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const milliseconds = MILLISECOND_PATTERN.exec(trimmed);
  if (milliseconds?.[1] !== undefined) return clampMs(Number(milliseconds[1]));
  const duration = DURATION_PATTERN.exec(trimmed);
  if (duration && trimmed !== '') {
    const [, hours, minutes, seconds] = duration;
    if (hours !== undefined || minutes !== undefined || seconds !== undefined) {
      return clampMs(
        (Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000
      );
    }
  }
  // A bare number here is seconds for some providers and a unix instant for
  // others. `absoluteMs` tells them apart by magnitude rather than guessing.
  const bare = Number(trimmed);
  if (Number.isFinite(bare)) {
    return bare > 1e9 ? absoluteMs(trimmed, at) : clampMs(bare * 1000);
  }
  return absoluteMs(trimmed, at);
}

/** An absolute instant (RFC3339, HTTP-date, or unix seconds/ms) as a delay. */
function absoluteMs(raw: string, at: number): number | undefined {
  const numeric = Number(raw);
  const epochMs = Number.isFinite(numeric)
    ? numeric > 1e12
      ? numeric
      : numeric * 1000
    : Date.parse(raw);
  if (!Number.isFinite(epochMs)) return undefined;
  return clampMs(epochMs - at);
}

/** Never negative (a window that already reopened is a zero wait), never absurd. */
function clampMs(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  return Math.min(Math.max(Math.round(value), 0), MAX_RESET_MS);
}
