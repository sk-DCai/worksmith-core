/**
 * The OUTER recovery loop's decision function — never AI SDK middleware.
 *
 * WHY THIS IS NOT MIDDLEWARE (implementation plan §3.2-3, a hard blocker).
 * A retry taken below `maxRetries: 0` is invisible: it mints no durable
 * attempt, writes no billing row, and collapses the `ModelDispatchError`
 * certainty axis that decides whether a redispatch is legal at all. Hermes
 * layered a 3-retry guard on top of the SDK's own 3 and turned a single 429
 * into nine billed provider calls per turn. Deciding HERE, at the attempt
 * boundary, is what keeps every retry a new durable attempt with its own
 * liability row — the never-double-bill property.
 *
 * THE TWO GATES, IN ORDER. A category never authorizes a retry on its own:
 *
 *  1. `isSafeToRetry(certainty)` — only `pre_acceptance | provider_idempotent |
 *     reconciled`. "The provider was rate-limited" is a statement about the
 *     answer; "nothing was generated" is a statement about the request, and
 *     only the second one makes a redispatch safe. A 429 that arrives
 *     mid-stream is not a retryable 429.
 *  2. `billing.status !== 'unknown_after_interrupt'` — an attempt whose spend
 *     nobody can account for is surfaced to the user and NEVER redispatched
 *     automatically. This is belt-and-braces with gate 1 (that billing status
 *     accompanies a non-pre-acceptance certainty today) and it is written out
 *     because it is the property the gate test pins, not an implementation
 *     detail of how the error was constructed.
 *
 * DELIBERATELY SMALLER THAN THE DONOR. Hermes' `FailoverReason` has 23
 * categories; this has 12. The extra granularity there feeds provider failover,
 * which we do not have yet — fallback and rotation need an entitlement-frame
 * change and land with sources in W4. A category we cannot act on differently
 * is a category that will drift out of date.
 */

import { dispatchError, isModelStreamStallError, isSafeToRetry } from './model-dispatch-error.js';
import { modelPreGenerationError } from './model-pre-generation-error.js';
import { classifyPreAcceptanceRejection } from './pre-acceptance-rejection.js';
import type { RateLimitObservation } from './rate-limit-observation.js';
import type { ModelAttemptBilling, ModelDispatchCertainty } from './types.js';

/**
 * Why a dispatch failed, in OUR vocabulary. Twelve values, closed: the durable
 * record and the UI must never carry provider prose, a URL, or a response body.
 */
export type RecoveryCategory =
  | 'rate_limit'
  | 'overloaded'
  | 'auth'
  | 'quota_exhausted'
  | 'network'
  | 'timeout'
  | 'invalid_request'
  | 'context_overflow'
  | 'content_filter'
  | 'provider_bug'
  | 'cancelled'
  | 'unknown';

/**
 * What the outer loop should do next.
 *
 *  - `backoff-with-jitter` — wait {@link RecoveryDecision.delayMs}, then open a
 *    NEW durable attempt. Never a retry in place.
 *  - `compress` — the request cannot fit; shrinking the context is the only
 *    thing that would change the answer. DEFERRED: classified here, wired to
 *    the compaction hooks in W1. Until then a `compress` decision is surfaced
 *    like an abort, because retrying an oversized prompt unchanged just burns
 *    another attempt.
 *  - `abort-visible` — stop, and show the user why.
 */
export type RecoveryAction = 'backoff-with-jitter' | 'compress' | 'abort-visible';

export interface RecoveryDecision {
  readonly category: RecoveryCategory;
  readonly action: RecoveryAction;
  /** The certainty the decision was made on, AFTER the pre-acceptance downgrade. */
  readonly certainty: ModelDispatchCertainty;
  readonly billingStatus: ModelAttemptBilling['status'];
  /** How long to wait before the next durable attempt. Always 0 unless backing off. */
  readonly delayMs: number;
  /**
   * Why a retryable-looking category is not being retried. Absent when the
   * action needs no explanation beyond its category.
   */
  readonly refusedRetryBecause?: RetryRefusal;
}

/** The closed set of reasons a category that could back off is not backing off. */
export type RetryRefusal =
  | 'outcome_not_safe_to_retry'
  | 'billing_unknown_after_interrupt'
  | 'attempts_exhausted'
  | 'wait_too_long';

export interface ClassifyRecoveryInput {
  /** The failure as thrown at the attempt boundary. */
  readonly cause: unknown;
  /** 1-based index of the attempt that just failed. Drives the backoff curve. */
  readonly attemptNumber: number;
  /** How many dispatches this step is allowed in total. */
  readonly maxAttempts: number;
  /**
   * Whether the provider streamed anything the model actually generated. A 4xx
   * is only provably pre-acceptance when nothing was generated; after content,
   * the same status code is a mid-stream interrupt.
   */
  readonly modelContentStreamed?: boolean;
  /** What the failing response's rate-limit headers said, if anything. */
  readonly observation?: RateLimitObservation;
  /** Injected for tests; jitter is real randomness in production. */
  readonly random?: () => number;
}

/** First retry waits about this long before jitter. */
export const BASE_BACKOFF_MS = 500;
/** The exponential curve stops growing here. */
const MAX_BACKOFF_MS = 30_000;
/**
 * A provider-stated wait longer than this is not something to sit through
 * silently — the run tells the user instead of parking a durable attempt for
 * minutes. `Retry-After` on a subscription window can be hours.
 */
export const MAX_AUTOMATIC_WAIT_MS = 60_000;

/** Categories whose remedy is "wait and open a new attempt". */
const BACKOFF_CATEGORIES: ReadonlySet<RecoveryCategory> = new Set<RecoveryCategory>([
  'rate_limit',
  'overloaded',
  'network',
  'timeout',
  'provider_bug',
]);

/**
 * Decide what to do about a failed dispatch.
 *
 * Pure: no clock, no sleep, no I/O. The caller waits and opens the next durable
 * attempt, so the policy stays testable and the loop stays where the durability
 * is.
 */
export function classifyRecovery(input: ClassifyRecoveryInput): RecoveryDecision {
  const failure = dispatchError(input.cause, 'unknown');
  const category = categorize(input.cause, failure.certainty);
  const { certainty, billingStatus } = effectiveDispatchOutcome(
    input.cause,
    input.modelContentStreamed === true
  );
  const base = { category, certainty, billingStatus } as const;

  if (category === 'context_overflow') return { ...base, action: 'compress', delayMs: 0 };
  if (!BACKOFF_CATEGORIES.has(category)) return { ...base, action: 'abort-visible', delayMs: 0 };

  const refusal = retryRefusal(certainty, billingStatus, input);
  if (refusal !== undefined) {
    return { ...base, action: 'abort-visible', delayMs: 0, refusedRetryBecause: refusal };
  }
  const delayMs = backoffDelayMs(input);
  if (delayMs > MAX_AUTOMATIC_WAIT_MS) {
    return { ...base, action: 'abort-visible', delayMs: 0, refusedRetryBecause: 'wait_too_long' };
  }
  return { ...base, action: 'backoff-with-jitter', delayMs };
}

/** What the attempt boundary should BELIEVE about a failure's outcome and spend. */
export interface EffectiveDispatchOutcome {
  readonly certainty: ModelDispatchCertainty;
  readonly billingStatus: ModelAttemptBilling['status'];
}

/**
 * Apply the pre-acceptance downgrade, once, for everyone who needs it.
 *
 * `runAgentTurn` stamps the durable dispatch marker `unknown` BEFORE calling the
 * provider and never revises it, so a deterministic pre-generation refusal — a
 * malformed tool name, an expired key, a 429 bounce — would otherwise be an
 * unknown outcome forever: a dead end in the UI, and a liability row that
 * counts against the spend window for a request that provably generated and
 * billed nothing. When no model content streamed and the failure is a 4xx, the
 * attempt is a no-spend pre-acceptance failure. Both the recovery decision and
 * the spend settlement have to agree on that, which is why it lives here rather
 * than in either caller.
 */
export function effectiveDispatchOutcome(
  cause: unknown,
  modelContentStreamed: boolean
): EffectiveDispatchOutcome {
  const failure = dispatchError(cause, 'unknown');
  const downgraded =
    failure.certainty === 'unknown' &&
    !modelContentStreamed &&
    !isModelStreamStallError(cause) &&
    classifyPreAcceptanceRejection(cause) !== undefined;
  const certainty: ModelDispatchCertainty = downgraded ? 'pre_acceptance' : failure.certainty;
  return {
    certainty,
    billingStatus:
      certainty === 'pre_acceptance' && failure.billing.status === 'unknown_after_interrupt'
        ? 'none'
        : failure.billing.status,
  };
}

function retryRefusal(
  certainty: ModelDispatchCertainty,
  billingStatus: ModelAttemptBilling['status'],
  input: ClassifyRecoveryInput
): RetryRefusal | undefined {
  if (billingStatus === 'unknown_after_interrupt') return 'billing_unknown_after_interrupt';
  if (!isSafeToRetry(certainty)) return 'outcome_not_safe_to_retry';
  if (input.attemptNumber >= input.maxAttempts) return 'attempts_exhausted';
  return undefined;
}

/**
 * Full jitter over a capped exponential curve: `random() * min(cap, base*2^n)`.
 *
 * Full jitter rather than a fixed backoff because the failure mode we are
 * pacing is CORRELATED — several of a workspace's runs hit the same provider
 * window at the same moment, and a deterministic backoff marches them into the
 * next wall together. A provider-stated wait, when we have one, is a FLOOR
 * rather than a replacement: the provider knows when its window reopens and we
 * do not, but jitter still spreads the herd that reopens with it.
 */
export function backoffDelayMs(input: ClassifyRecoveryInput): number {
  const random = input.random ?? Math.random;
  const exponent = Math.max(0, Math.min(input.attemptNumber - 1, 16));
  const ceiling = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent);
  const jittered = Math.round(clampUnit(random()) * ceiling);
  const stated = statedWaitMs(input.observation);
  if (stated === undefined) return jittered;
  return stated + Math.round(clampUnit(random()) * BASE_BACKOFF_MS);
}

/** The provider's own answer about when to come back, if it gave one. */
function statedWaitMs(observation: RateLimitObservation | undefined): number | undefined {
  if (observation === undefined) return undefined;
  const candidates = [
    observation.retryAfterMs,
    observation.requestsRemaining === 0 ? observation.requestsResetMs : undefined,
    observation.tokensRemaining === 0 ? observation.tokensResetMs : undefined,
  ].filter((value): value is number => typeof value === 'number' && value >= 0);
  if (candidates.length === 0) return undefined;
  return Math.max(...candidates);
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
}

/** How far down a `cause` chain to look. Mirrors `pre-acceptance-rejection.ts`. */
const MAX_CAUSE_DEPTH = 8;
/** A response body larger than this is not an error envelope worth parsing. */
const MAX_PARSED_BODY_BYTES = 64 * 1024;

const RATE_LIMIT_CODES = new Set(['rate_limit_error', 'rate_limit_exceeded', 'too_many_requests']);
const OVERLOADED_CODES = new Set([
  'overloaded_error',
  'model_overloaded',
  'service_unavailable',
  'server_overloaded_error',
]);
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'credit_balance_too_low',
  'billing_hard_limit_reached',
  'quota_exceeded',
  'insufficient_balance',
]);
const CONTEXT_OVERFLOW_CODES = new Set([
  'context_length_exceeded',
  'prompt_too_long',
  'string_above_max_length',
  'max_tokens_exceeded',
  'request_too_large',
]);
const CONTENT_FILTER_CODES = new Set([
  'content_filter',
  'content_policy_violation',
  'responsible_ai_policy_violation',
]);
const AUTH_CODES = new Set([
  'authentication_error',
  'invalid_api_key',
  'permission_error',
  'permission_denied',
]);

/**
 * Name the failure.
 *
 * Status code first, because it is the one signal every provider agrees on, and
 * a narrow provider code allowlist second, because status alone cannot separate
 * "this prompt is too long" (400) from "this prompt is malformed" (400) or
 * "you are out of credit" (400 on some providers, 402 on others). Only codes on
 * the allowlist are read; the strings never leave this module.
 */
function categorize(cause: unknown, certainty: ModelDispatchCertainty): RecoveryCategory {
  const preparation = modelPreGenerationError(cause);
  if (preparation) {
    if (preparation.kind === 'model_connection_unavailable') return 'auth';
    if (preparation.kind === 'model_rate_limited') return 'quota_exhausted';
    return preparation.retryable ? 'network' : 'invalid_request';
  }
  if (isModelStreamStallError(cause)) return 'timeout';
  const name = errorName(cause);
  if (name === 'AbortError') return 'cancelled';
  if (name === 'TimeoutError') return 'timeout';
  if (isRefusedCredential(cause)) return 'auth';
  const code = providerErrorCode(cause);
  if (code !== undefined) {
    if (CONTEXT_OVERFLOW_CODES.has(code)) return 'context_overflow';
    if (QUOTA_CODES.has(code)) return 'quota_exhausted';
    if (CONTENT_FILTER_CODES.has(code)) return 'content_filter';
    if (RATE_LIMIT_CODES.has(code)) return 'rate_limit';
    if (OVERLOADED_CODES.has(code)) return 'overloaded';
    if (AUTH_CODES.has(code)) return 'auth';
  }
  const statusCode = apiCallStatusCode(cause);
  if (statusCode !== undefined) return categorizeStatus(statusCode);
  // No HTTP answer at all. A transport-level failure (DNS, reset connection,
  // TLS) is the overwhelmingly common shape here; `certainty` is what keeps it
  // from being retried once the stream had already started.
  if (isTransportFailure(cause)) return 'network';
  return certainty === 'pre_acceptance' ? 'network' : 'unknown';
}

/**
 * The host refused the credential lease outright (the desktop's
 * `CredentialUnavailableDispatchError` with `retryable: false`). It carries no
 * HTTP status, so it would otherwise read as a pre-acceptance network failure
 * and be redispatched into the same refusal. Matched structurally by name, like
 * the API errors below, because the class lives in the host, not here.
 */
function isRefusedCredential(cause: unknown): boolean {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    const candidate = current as { readonly retryable?: unknown; readonly cause?: unknown };
    if (errorName(current) === 'CredentialUnavailableDispatchError') {
      return candidate.retryable === false;
    }
    current = candidate.cause;
  }
  return false;
}

function categorizeStatus(statusCode: number): RecoveryCategory {
  if (statusCode === 401 || statusCode === 403) return 'auth';
  if (statusCode === 402) return 'quota_exhausted';
  if (statusCode === 408) return 'timeout';
  if (statusCode === 413) return 'context_overflow';
  if (statusCode === 429) return 'rate_limit';
  if (statusCode === 503 || statusCode === 529) return 'overloaded';
  if (statusCode >= 400 && statusCode <= 499) return 'invalid_request';
  if (statusCode >= 500) return 'provider_bug';
  return 'unknown';
}

function errorName(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null) return undefined;
  const name = (cause as { readonly name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
}

/**
 * A failure with no HTTP status that looks like the transport gave up. Node
 * surfaces these as a `TypeError: fetch failed` with an errno cause, so both
 * shapes are accepted.
 */
function isTransportFailure(cause: unknown): boolean {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    const candidate = current as { readonly code?: unknown; readonly cause?: unknown };
    if (typeof candidate.code === 'string' && candidate.code.startsWith('E')) return true;
    current = candidate.cause;
  }
  return false;
}

/**
 * The provider's own error code, lowercased, from the shapes the AI SDK's
 * `APICallError` actually carries: a parsed `data.error.{type,code}`, or the
 * same shape inside `responseBody` when the provider left it as a string.
 */
export function providerErrorCode(cause: unknown): string | undefined {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const candidate = current as {
      readonly data?: unknown;
      readonly responseBody?: unknown;
      readonly cause?: unknown;
    };
    const fromData = errorEnvelopeCode(candidate.data);
    if (fromData !== undefined) return fromData;
    if (
      typeof candidate.responseBody === 'string' &&
      candidate.responseBody.length <= MAX_PARSED_BODY_BYTES
    ) {
      const fromBody = errorEnvelopeCode(parseJsonOrUndefined(candidate.responseBody));
      if (fromBody !== undefined) return fromBody;
    }
    current = candidate.cause;
  }
  return undefined;
}

function errorEnvelopeCode(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const envelope = (value as { readonly error?: unknown }).error;
  const source = typeof envelope === 'object' && envelope !== null ? envelope : value;
  const fields = source as { readonly type?: unknown; readonly code?: unknown };
  for (const field of [fields.code, fields.type]) {
    if (typeof field === 'string' && field.length > 0 && field.length <= 128) {
      return field.toLowerCase();
    }
  }
  return undefined;
}

function parseJsonOrUndefined(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * The HTTP status of the innermost AI-SDK API call error in the chain. Matched
 * structurally, not by `instanceof`: the provider packages are duplicated
 * across the workspace module graph.
 */
export function apiCallStatusCode(cause: unknown): number | undefined {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const candidate = current as {
      readonly statusCode?: unknown;
      readonly url?: unknown;
      readonly cause?: unknown;
    };
    if (typeof candidate.statusCode === 'number' && typeof candidate.url === 'string') {
      return candidate.statusCode;
    }
    current = candidate.cause;
  }
  return undefined;
}
