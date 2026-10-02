// Own-key transport resilience (L1-7b).
//
// A dispatch on a resend-safe route (the person's own-key Bedrock, or a model
// on this machine: `isResendSafeRoute`) that fails in the TRANSPORT is sent
// again after a wait, for as long as the run's budget allows: a dropped
// connection, a reset, DNS, TLS, a socket timeout, or a 5xx, 429 or 408 answer
// (a 429 refused before acceptance is first put to the source layer, which may
// move the run to a fallback instead: BEDROCK-FAILOVER-1).
// Re-sending there costs only tokens (L1-6). That holds before any model output
// arrived (L1-7b) and, since L1-7c, after it too, while the step is RESEND-SAFE:
// no tool call of the step has been dispatched (see `isRetryableTransportFailure`).
// The managed route, a step whose tool call was dispatched, a stall, a provider
// verdict about the request (4xx) and the local fragment-limit refusal are never
// retried here. (RT-3: a stall on a resend-safe route is recovered from the
// checkpoint by the runtime instead, `stallTurnErrorKind`.) A committed effect is never re-run: the retry resends the
// step's model call from its checkpoint, whose tool results are already durable.

import { isResendSafeRoute, type RunAdmissionLane } from '@worksmith/protocol';
import { isModelStreamStallError } from './model-dispatch-error.js';
import { readRateLimitHeaders } from './rate-limit-observation.js';
import { apiCallStatusCode, backoffDelayMs, classifyRecovery } from './recovery-policy.js';

/** An attended run gives up after this long without reaching the model. */
export const ATTENDED_TRANSPORT_RETRY_BUDGET_MS = 2 * 60_000;
/** A background run keeps trying for this long. */
export const BACKGROUND_TRANSPORT_RETRY_BUDGET_MS = 30 * 60_000;
/** No single wait is longer; a provider asking for longer ends the retries. */
export const TRANSPORT_RETRY_MAX_WAIT_MS = 60_000;

/** The retry budget for a run in this admission lane. */
export const transportRetryBudgetMs = (lane: RunAdmissionLane): number =>
  lane === 'background' ? BACKGROUND_TRANSPORT_RETRY_BUDGET_MS : ATTENDED_TRANSPORT_RETRY_BUDGET_MS;

/** How far down a `cause` chain to look for response headers. */
const MAX_CAUSE_DEPTH = 8;
const TRANSIENT_CATEGORIES = new Set(['timeout', 'rate_limit', 'overloaded', 'provider_bug']);
/**
 * The network errnos (CL-364) and undici's socket and connect errors. A local
 * errno (EACCES, ENOENT, EMFILE…) is not the network, and retrying it for up to
 * 30 minutes could not help.
 */
const NETWORK_ERRNOS: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);
const isTransportErrorCode = (code: string) =>
  NETWORK_ERRNOS.has(code) || /^UND_ERR_[A-Z_]+$/u.test(code);

export interface TransportFailure {
  readonly cause: unknown;
  readonly providerId: string;
  readonly modelContentStreamed: boolean;
  /** Whether a tool call of this step began executing (L1-7c). */
  readonly toolCallDispatched: boolean;
}

/** `not_transport`: the normal recovery path decides. `exhausted`: stop, the model is unreachable. */
export type TransportRetryDecision =
  | { readonly kind: 'not_transport' }
  | { readonly kind: 'retry'; readonly delayMs: number }
  | { readonly kind: 'exhausted' };

/**
 * Whether this failure is one a transport retry may resend.
 *
 * L1-7c, ruling CL-532: a step cut AFTER its reply started is RESEND-SAFE when
 * no tool call from it has been dispatched, meaning no tool execute started (an
 * effect intent is only ever recorded inside one). Streamed text and reasoning,
 * and a tool-call part still streaming, are thrown away and re-asked. Once a
 * call was dispatched the step keeps today's path (`outcome_unknown`, L1-8b).
 * A cut before any output keeps L1-7b's rule unchanged.
 */
export function isRetryableTransportFailure(failure: TransportFailure): boolean {
  if (!isResendSafeRoute(failure.providerId)) return false;
  if (failure.modelContentStreamed && failure.toolCallDispatched) return false;
  if (isModelStreamStallError(failure.cause)) return false;
  const status = apiCallStatusCode(failure.cause);
  if (status === undefined) return hasTransportErrorCode(failure.cause);
  if (status < 500 && status !== 408 && status !== 429) return false;
  // A 429 or 5xx whose body says the account is out of credit, or the request
  // is too big, is a verdict about the request rather than a transient failure.
  const { category } = classifyRecovery({ cause: failure.cause, attemptNumber: 1, maxAttempts: 2 });
  return TRANSIENT_CATEGORIES.has(category);
}

/**
 * One step's transport retries. `next` is called for each failed dispatch; the
 * budget runs from the first transport failure, so a later success and a new
 * outage in the same step share it.
 *
 * BEDROCK-FAILOVER-1: the loop puts a failure to the source layer BEFORE this
 * retry may re-send it (a rate-limited source with a chain moves to its
 * fallback at once). `sourceAsked` records a consultation that ran;
 * `askSourceFirst` then refuses a second one for the same (provider, model)
 * pair while this retry would re-send, so a long budget writes one freeze and
 * one diagnostic per pair, not one per re-send. A failure this retry would NOT
 * re-send is always put to the source layer, exactly as before.
 */
export function createTransportRetry(options: {
  readonly budgetMs: number;
  readonly now: () => number;
  readonly random?: () => number;
}) {
  let firstFailureAt: number | undefined;
  let retries = 0;
  const asked = new Set<string>();
  const pair = (failure: TransportFailure, modelId: string) => `${failure.providerId}|${modelId}`;
  return {
    askSourceFirst(failure: TransportFailure, modelId: string): boolean {
      return !(asked.has(pair(failure, modelId)) && isRetryableTransportFailure(failure));
    },
    sourceAsked(failure: TransportFailure, modelId: string): void {
      asked.add(pair(failure, modelId));
    },
    next(failure: TransportFailure): TransportRetryDecision {
      if (!isRetryableTransportFailure(failure)) return { kind: 'not_transport' };
      const now = options.now();
      firstFailureAt ??= now;
      retries += 1;
      const observation = readRateLimitHeaders(responseHeaders(failure.cause), now);
      const delayMs = backoffDelayMs({
        cause: failure.cause,
        attemptNumber: retries,
        maxAttempts: Number.POSITIVE_INFINITY,
        ...(observation === undefined ? {} : { observation }),
        ...(options.random === undefined ? {} : { random: options.random }),
      });
      if (delayMs > TRANSPORT_RETRY_MAX_WAIT_MS) return { kind: 'exhausted' };
      if (now + delayMs - firstFailureAt > options.budgetMs) return { kind: 'exhausted' };
      return { kind: 'retry', delayMs };
    },
  };
}

/** The response headers of the innermost API call error that has them. */
function responseHeaders(cause: unknown): unknown {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const candidate = current as { readonly responseHeaders?: unknown; readonly cause?: unknown };
    if (candidate.responseHeaders !== undefined) return candidate.responseHeaders;
    current = candidate.cause;
  }
  return undefined;
}

/** No HTTP answer at all, and the transport said why: the request never got a response. */
function hasTransportErrorCode(cause: unknown): boolean {
  return transportErrorCode(cause) !== undefined;
}

/**
 * The network errno or undici code a failure carries down its cause chain, or
 * undefined. Only those codes are returned, so the diagnostic line that prints
 * it can never print anything else a provider put in `code`.
 */
export function transportErrorCode(cause: unknown): string | undefined {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const candidate = current as { readonly code?: unknown; readonly cause?: unknown };
    if (typeof candidate.code === 'string' && isTransportErrorCode(candidate.code))
      return candidate.code;
    current = candidate.cause;
  }
  return undefined;
}
