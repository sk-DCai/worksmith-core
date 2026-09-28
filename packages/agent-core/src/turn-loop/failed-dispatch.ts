import { isResendSafeRoute } from '@worksmith/protocol';
import {
  classifyModelInterruption,
  dispatchError,
  ModelDispatchError,
  withInterruption,
} from './model-dispatch-error.js';
import { classifyPreAcceptanceRejection } from './pre-acceptance-rejection.js';

/** What the turn loop knows about a model dispatch that threw. */
export interface FailedDispatchInput {
  readonly cause: unknown;
  /** A tool delivery or lifecycle failure: the provider's answer was already accepted. */
  readonly delivered: boolean;
  readonly dispatchRecorded: boolean;
  readonly streamStalled: boolean;
  readonly cancelled: boolean;
  readonly modelContentStreamed: boolean;
}

/**
 * Classify a failed model dispatch for the attempt row: its certainty and
 * billing, whether it was provably refused before generation, and why it was
 * interrupted. Moved out of `runAgentTurn` unchanged.
 */
export function classifyFailedDispatch(input: FailedDispatchInput) {
  const reportedFailure = dispatchError(
    input.cause,
    input.delivered ? 'accepted' : input.dispatchRecorded ? 'unknown' : 'pre_acceptance'
  );
  // The dispatch marker is stamped `unknown` BEFORE the provider is called
  // and is never revised, so a deterministic pre-generation refusal used to
  // terminalize the run as outcome_unknown — a dead end in the UI for a
  // failure that provably generated and billed nothing. Downgrade it here:
  // the attempt becomes a no-spend pre-acceptance failure, so the run ends
  // FAILED and the task stays retryable.
  const preAcceptanceRejection =
    reportedFailure.certainty === 'unknown' &&
    !input.streamStalled &&
    !input.cancelled &&
    !input.modelContentStreamed
      ? classifyPreAcceptanceRejection(input.cause)
      : undefined;
  // Which of the runner's failures this was. The runner throws three
  // genuinely different things into this one catch — a durable chunk the
  // run's own stream refused (`partial`), the inactivity watchdog, and
  // anything else the provider stream did (`unknown`) — and every one of
  // them used to reach the attempt row as the same sentence. The outcome
  // is untouched by the classification: it only records WHY.
  const interruptionCause = classifyModelInterruption({
    cause: input.cause,
    certainty: reportedFailure.certainty,
    modelOutputStreamed: input.modelContentStreamed,
  });
  const modelFailure = withInterruption(
    preAcceptanceRejection
      ? new ModelDispatchError('pre_acceptance', reportedFailure.message, input.cause)
      : reportedFailure,
    interruptionCause
  );
  return { modelFailure, preAcceptanceRejection, interruptionCause };
}

/**
 * RT-3: how a watchdog stall ends the step. A stall is never re-sent inside the
 * step; on a resend-safe route (own-key Bedrock, local) it is recovered from the
 * checkpoint instead. With no tool call of the step dispatched it is
 * `model_unreachable`, which the runtime re-queues as a C1 recovery episode
 * under the L1-8a bound. With one dispatched it is `model_outcome_unknown`,
 * which goes through the same crash-repair path an app crash takes, so a
 * committed effect is reused and never re-run. Any other route (managed) keeps
 * failing the run (D5).
 */
export function stallTurnErrorKind(
  providerId: string,
  toolCallDispatched: boolean
): 'model_unreachable' | 'model_outcome_unknown' | 'model_stream_failed' {
  if (!isResendSafeRoute(providerId)) return 'model_stream_failed';
  return toolCallDispatched ? 'model_outcome_unknown' : 'model_unreachable';
}
