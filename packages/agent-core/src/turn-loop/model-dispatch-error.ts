import {
  isRetrySafeDispatchCertainty,
  UI_MESSAGE_CHUNK_SHAPE_REFUSAL_PREFIX,
} from '@worksmith/protocol';
import type { ModelAttemptBilling, ModelDispatchCertainty } from './types.js';

const MODEL_STREAM_STALL_BRAND = Symbol.for('@worksmith/agent-core/model-stream-stall');

/**
 * Why an interrupted model attempt stopped. A closed set, and the reason the
 * set exists: the runner throws three genuinely different failures into the
 * loop's single catch — a durable chunk the run's own stream refused, the
 * inactivity watchdog, and anything else the provider stream did — and all
 * three used to reach the durable attempt row as one sentence, "model
 * generation interrupted". A drive could then report that an attempt stopped
 * but never which of the three had happened.
 *
 * Certainty is unchanged by any of this: these name the CAUSE, not the outcome.
 */
export type ModelInterruptionCause =
  | 'durable_chunk_refused'
  | 'stream_stalled_before_output'
  | 'stream_stalled_after_output'
  | 'stream_error';

/**
 * The durable interruption reason for each cause. Fixed strings from a closed
 * vocabulary — the durable record and the audit trail never carry provider or
 * adapter prose. `stream_error` keeps the sentence every interruption used to
 * write, so a reason that still reads "model generation interrupted" now MEANS
 * the residual: not a refusal, not a stall.
 */
export const MODEL_INTERRUPTION_REASON: Readonly<Record<ModelInterruptionCause, string>> = {
  durable_chunk_refused: 'durable stream refused a chunk',
  stream_stalled_before_output: 'model stream stalled before any model output',
  stream_stalled_after_output: 'model stream stalled after partial model output',
  stream_error: 'model generation interrupted',
};

export class ModelDispatchError extends Error {
  readonly certainty: ModelDispatchCertainty;
  readonly billing: ModelAttemptBilling;
  override readonly cause: unknown;
  /**
   * How the model stream ended, once the turn loop has classified it.
   *
   * Undefined on the error as the runner throws it: the runner cannot know
   * whether any model output had already reached the run's durable stream, and
   * that is precisely what separates a stall before the first chunk from a
   * stall between chunks. The loop classifies and tags the failure it records.
   *
   * It describes a stream that existed. A failure refused BEFORE the stream —
   * a spend refusal, a pre-acceptance rejection — is named by that instead, and
   * the durable reason takes the more specific classification.
   */
  readonly interruption: ModelInterruptionCause | undefined;

  constructor(
    certainty: ModelDispatchCertainty,
    message: string,
    cause?: unknown,
    billing: ModelAttemptBilling = certainty === 'pre_acceptance'
      ? { status: 'none' }
      : { status: 'unknown_after_interrupt' },
    interruption?: ModelInterruptionCause
  ) {
    super(message);
    this.name = 'ModelDispatchError';
    this.certainty = certainty;
    this.billing = billing;
    this.cause = cause;
    this.interruption = interruption;
  }
}

/**
 * A provider stream that stopped producing data before its message lifecycle
 * completed. The dispatch/billing outcome can still be unknown, but the turn
 * itself has a definite failed outcome: no complete model result exists to
 * reconcile or resume.
 */
/** Which silence window ran out (see `stall-windows.ts`). */
export type StallWindow = 'first_chunk' | 'tool_input' | 'between_chunks';

export class ModelStreamStallError extends ModelDispatchError {
  readonly [MODEL_STREAM_STALL_BRAND] = true;

  constructor(
    timeoutMs: number,
    /** The window that expired; it names the interruption cause (INTERRUPT-CAUSE-1). */
    readonly window?: StallWindow
  ) {
    // A stalled stream has no complete result to reconcile. The live turn can
    // fail definitively, but the provider request and billing outcome remain
    // unknown. Do not label it idempotent: a crash between attempt interruption
    // and run finalization must never authorize an automatic redispatch.
    super('unknown', `model stream produced no data for ${timeoutMs}ms`);
    this.name = 'ModelStreamStallError';
  }
}

/** Stable across workspace/module-loader copies where `instanceof` is not. */
export function isModelStreamStallError(cause: unknown): cause is ModelStreamStallError {
  return (
    cause instanceof ModelStreamStallError ||
    (cause !== null &&
      typeof cause === 'object' &&
      MODEL_STREAM_STALL_BRAND in cause &&
      cause[MODEL_STREAM_STALL_BRAND] === true)
  );
}

/**
 * Which of the runner's failures this was.
 *
 * `partial` has exactly one producer — a durable chunk write that the run's own
 * stream refused (`ai-sdk-model-step-runner` wraps both persist sites) — so the
 * certainty itself is the discriminator, and no coupling to the runner's private
 * failure class is needed. A stall is branded. Everything else is the residual.
 *
 * `modelOutputStreamed` is the loop's own fact: whether a chunk of real model
 * output (not stream scaffolding) reached the durable writer before the
 * failure. That, not a timeout constant, is what tells the two stalls apart.
 */
export function classifyModelInterruption(input: {
  readonly cause: unknown;
  readonly certainty: ModelDispatchCertainty;
  readonly modelOutputStreamed: boolean;
}): ModelInterruptionCause {
  if (input.certainty === 'partial') return 'durable_chunk_refused';
  if (isModelStreamStallError(input.cause)) {
    return input.modelOutputStreamed
      ? 'stream_stalled_after_output'
      : 'stream_stalled_before_output';
  }
  return 'stream_error';
}

/** How far down a `cause` chain to look for the refusal. */
const MAX_CAUSE_DEPTH = 8;

/**
 * The protocol's refusal sentence, when a refused durable write carries one.
 *
 * Our own vocabulary and nothing else: the prefix is written by
 * `run-stream-state.ts` (and by the in-memory double), and the sentence after
 * it comes from the closed list of refusals in `ui-message-lifecycle.ts`. A
 * chunk the schema refused carries the shape prefix instead, followed by the
 * rule `describeUiMessageChunkRefusal` named (chunk type, top-level field and
 * the schema's own message — never chunk content). A
 * refusal that does not carry either prefix — a disk failure, a lease conflict —
 * contributes no detail at all rather than leaking adapter prose into the
 * durable record.
 */
const REFUSAL_PREFIXES = [
  'AI message chunk lifecycle is invalid: ',
  UI_MESSAGE_CHUNK_SHAPE_REFUSAL_PREFIX,
] as const;
const MAX_REFUSAL_DETAIL_LENGTH = 200;

export function durableChunkRefusalDetail(cause: unknown): string | undefined {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const candidate = current as { readonly message?: unknown; readonly cause?: unknown };
    const message = candidate.message;
    const prefix =
      typeof message === 'string'
        ? REFUSAL_PREFIXES.find((known) => message.startsWith(known))
        : undefined;
    if (typeof message === 'string' && prefix !== undefined) {
      const detail = message.slice(prefix.length).trim();
      return detail.length === 0 ? undefined : detail.slice(0, MAX_REFUSAL_DETAIL_LENGTH);
    }
    current = candidate.cause;
  }
  return undefined;
}

/**
 * A base `ModelDispatchError` carrying this failure's outcome and the cause the
 * loop classified: certainty, billing, message and cause are copied verbatim, so
 * nothing about the outcome moves.
 *
 * A new instance rather than a mutated one — and a BASE one, so a subclass
 * (`ModelStreamStallError`, `AttemptSpendRefusedError`) keeps its own fields
 * only on the original. Pass the thrown `cause` to anything that tests for a
 * subclass; the loop does, and reads this value for nothing but its certainty
 * and billing.
 */
export function withInterruption(
  failure: ModelDispatchError,
  interruption: ModelInterruptionCause
): ModelDispatchError {
  return new ModelDispatchError(
    failure.certainty,
    failure.message,
    failure.cause,
    failure.billing,
    interruption
  );
}

export function dispatchError(
  cause: unknown,
  fallbackCertainty: ModelDispatchCertainty = 'unknown'
): ModelDispatchError {
  if (cause instanceof ModelDispatchError) return cause;
  return new ModelDispatchError(
    fallbackCertainty,
    cause instanceof Error ? cause.message : 'model dispatch failed',
    cause
  );
}

/** The shared retry-safe certainty list (L1-6); in-process retry never re-sends an unknown dispatch. */
export function isSafeToRetry(certainty: ModelDispatchCertainty): boolean {
  return isRetrySafeDispatchCertainty(certainty);
}
