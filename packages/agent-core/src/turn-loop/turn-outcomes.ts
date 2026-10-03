// How a turn ENDS, and how it says so — the terminal half of `runAgentTurn`.
//
// Split out of the loop because these are a different kind of code from the
// loop itself. The loop decides what to do NEXT; everything here decides what a
// turn that is already over becomes: the durable interruption reason, the result
// a resumed terminal checkpoint replays, a step's terminal fields and what it
// commits when the next step's context could not be assembled, and the
// suspension envelope. They share one property
// the loop does not — none of them can change the outcome, only describe it —
// and keeping them beside the dispatch loop made the file long enough to hide
// exactly that distinction.

import type { AttemptInterruptionCause } from '@worksmith/protocol';
import { err, type Result } from '../shared/result.js';
import {
  ATTEMPT_SPEND_REFUSAL_REASON,
  type AttemptSpendRefusal,
} from './attempt-spend-checkpoint.js';
import { attemptInterruptionCause, type InterruptionFacts } from './interruption-cause.js';
import {
  durableChunkRefusalDetail,
  MODEL_INTERRUPTION_REASON,
  type ModelInterruptionCause,
} from './model-dispatch-error.js';
import {
  PRE_ACCEPTANCE_REJECTION_REASON,
  type PreAcceptanceRejection,
} from './pre-acceptance-rejection.js';
import { safeLogContext, safeTurnError } from './safe-errors.js';
import { modelStepCount } from './tool-step-outcome.js';
import { buildCheckpoint, terminalError } from './turn-checkpoint.js';
import { finalizeAgentTurn } from './turn-finalization.js';
import type {
  RunAgentTurnError,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  RunAgentTurnResult,
  SuspensionInfo,
  TurnCheckpoint,
  TurnExecutionResult,
} from './types.js';

/**
 * The durable interruption reason for a failed model attempt. Every branch is a
 * fixed string from a closed vocabulary — the durable record and the audit trail
 * must never carry provider or adapter detail.
 *
 * The branches are ordered by how much they know: a failure refused before the
 * stream existed (a spend refusal, a pre-acceptance rejection) names itself,
 * and only what is left falls through to the stream-level cause.
 */
export function interruptionReason(input: {
  readonly interruptedDelivery: boolean;
  readonly lifecycleFailure: boolean;
  readonly dispatchRecorded: boolean;
  readonly duringCallCancellation: boolean;
  readonly spendRefusal: AttemptSpendRefusal | undefined;
  readonly preAcceptanceRejection: PreAcceptanceRejection | undefined;
  readonly interruption: ModelInterruptionCause;
  /** The protocol's own refusal sentence, when a refused durable write had one. */
  readonly refusalDetail: string | undefined;
}): string {
  if (input.interruptedDelivery) return 'tool delivery ownership ended before effect execution';
  if (input.lifecycleFailure) return 'mandatory tool lifecycle interrupted';
  if (!input.dispatchRecorded) return 'model dispatch marker failed';
  if (input.duringCallCancellation) return 'model attempt cancelled';
  // Ahead of the pre-acceptance branch because a spend refusal IS a
  // pre-acceptance failure and would otherwise be described as one — accurate
  // about the certainty, silent about the cause. Nothing here is provider
  // prose: the strings are ours, fixed, and shared with the refusal itself.
  if (input.spendRefusal) return ATTEMPT_SPEND_REFUSAL_REASON[input.spendRefusal];
  if (input.preAcceptanceRejection) {
    return PRE_ACCEPTANCE_REJECTION_REASON[input.preAcceptanceRejection.kind];
  }
  // The refusal sentence is the whole diagnostic value of a refused durable
  // write — "durable stream refused a chunk" alone says which of the runner's
  // failures it was, but not which rule the chunk broke. It is our own closed
  // vocabulary (see `durableChunkRefusalDetail`), never adapter prose.
  if (input.interruption === 'durable_chunk_refused' && input.refusalDetail !== undefined) {
    return `${MODEL_INTERRUPTION_REASON.durable_chunk_refused}: ${input.refusalDetail}`;
  }
  return MODEL_INTERRUPTION_REASON[input.interruption];
}

/**
 * The attempt row's two descriptions of one interruption: the reason sentence
 * and the closed cause (INTERRUPT-CAUSE-1). One call, so they always describe
 * the same branch.
 */
export function interruptionRecord(facts: InterruptionFacts): {
  readonly reason: string;
  readonly cause: AttemptInterruptionCause;
} {
  return {
    reason: interruptionReason({ ...facts, refusalDetail: durableChunkRefusalDetail(facts.cause) }),
    cause: attemptInterruptionCause(facts),
  };
}

export function checkpointResult(
  checkpoint: TurnCheckpoint | null,
  turn: RunAgentTurnInput,
  ports: RunAgentTurnPorts,
  runId: string
): Promise<Result<RunAgentTurnResult, RunAgentTurnError>> | null {
  if (!checkpoint) return null;
  if (checkpoint.terminalError) {
    return Promise.resolve(err(safeTurnError(checkpoint.terminalError.kind)));
  }
  if (checkpoint.terminalSuspension) {
    return finalizeSuspension({
      turn,
      ports,
      runId,
      modelId: checkpoint.provider.modelId,
      checkpoint,
      suspension: checkpoint.terminalSuspension,
    });
  }
  if (!checkpoint.terminalFinishReason) return null;
  const terminal: TurnExecutionResult = {
    uiMessages: checkpoint.uiMessages,
    steps: checkpoint.steps,
    finishReason: checkpoint.terminalFinishReason,
  };
  if (checkpoint.terminalFinishReason !== 'stop') {
    return Promise.resolve(terminalError(checkpoint.terminalFinishReason, checkpoint.maxSteps));
  }
  return finalizeAgentTurn({
    turn,
    ports,
    runId,
    modelId: checkpoint.provider.modelId,
    stream: terminal,
    // A resumed terminal checkpoint stamps the epoch it RAN under, never the
    // one this process would compute now: the message being recorded was
    // produced by that capability surface, and re-stamping it with today's
    // would assert a provenance that never existed.
    ...(checkpoint.capabilityEpoch ? { capabilityEpoch: checkpoint.capabilityEpoch } : {}),
  });
}

/** The terminal fields a step's checkpoint carries when the step ends the turn. */
export type StepEnding = Pick<
  TurnCheckpoint,
  'terminalError' | 'terminalSuspension' | 'terminalFinishReason'
>;

/**
 * How a completed step ends the turn, if it does: every reason it is
 * terminal-and-bad (`durableStepError`), a pending suspension, or a finished
 * step. A `tool-calls` step that did not yield continues, and carries nothing.
 */
export function stepEnding(input: {
  readonly durableStepError: RunAgentTurnError | undefined;
  readonly pendingSuspension: SuspensionInfo | null;
  readonly yieldedToUser: boolean;
  readonly finishReason: TurnExecutionResult['finishReason'];
}): StepEnding {
  const { durableStepError, pendingSuspension, yieldedToUser, finishReason } = input;
  return {
    ...(durableStepError ? { terminalError: durableStepError } : {}),
    ...(pendingSuspension ? { terminalSuspension: pendingSuspension } : {}),
    // A yielded turn is durably terminal as `stop` — the honest description
    // (complete, nothing failed), and the one a repaired checkpoint settles
    // as completed rather than as the step-limit shape `tool-calls` maps to.
    ...(!durableStepError && !pendingSuspension && (finishReason !== 'tool-calls' || yieldedToUser)
      ? { terminalFinishReason: yieldedToUser ? 'stop' : finishReason }
      : {}),
  };
}

/** Everything `buildCheckpoint` takes: the loop builds one and hands it to both. */
export type CheckpointInput = Parameters<typeof buildCheckpoint>[0];

/**
 * RUN-END-2 (CL-1155, v1.1 CL-1211): what a step commits when the checkpoint
 * for the NEXT step could not be built (its context assembly threw), and the
 * error the turn then ends with. It commits the same checkpoint without
 * assembling the context, so the step is recorded as it ran, with its own
 * ending, its private message, its instruction fragments and the provider it
 * ran on. An ending step never needed the next step prepared:
 *  - a pending approval keeps its suspension, and the loop suspends as before;
 *  - an answer, a yield, a guard or judge stop and an output-limit stop commit
 *    their own ending, and the loop ends the turn with it;
 *  - a step that would have CONTINUED commits with no terminal, as the step
 *    limit's does, and the turn pauses: `step_limit_exceeded` if that step
 *    used the allowance (so one Continue, which grants another, is enough),
 *    else `step_preparation_failed`. The runtime parks a job with Continue.
 */
export async function failedStepPreparation(
  input: CheckpointInput,
  stepLimit: number
): Promise<{ readonly checkpoint: TurnCheckpoint; readonly error?: RunAgentTurnError }> {
  const fallback = await buildCheckpoint({ ...input, skipAssembly: true });
  if (!fallback.ok) throw fallback.error;
  const ends = input.terminalSuspension || input.terminalError || input.terminalFinishReason;
  const error = ends
    ? undefined
    : safeTurnError(
        modelStepCount(input.steps) >= stepLimit ? 'step_limit_exceeded' : 'step_preparation_failed'
      );
  input.ports.logger.warn(
    error
      ? 'next step could not be prepared; pausing'
      : 'next step could not be prepared; the step keeps its own ending',
    {
      runId: input.runId,
      stepIndex: input.stepIndex,
      ...safeLogContext(error?.kind ?? 'step_committed_unassembled'),
    }
  );
  return error ? { checkpoint: fallback.value, error } : { checkpoint: fallback.value };
}

export function finalizeSuspension(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly runId: string;
  readonly modelId: string;
  readonly checkpoint: TurnCheckpoint;
  readonly suspension: SuspensionInfo;
}) {
  return finalizeAgentTurn({
    turn: input.turn,
    ports: input.ports,
    runId: input.runId,
    modelId: input.modelId,
    stream: {
      uiMessages: input.checkpoint.uiMessages,
      steps: input.checkpoint.steps,
      finishReason: 'tool-calls',
    },
    suspension: input.suspension,
    ...(input.checkpoint.capabilityEpoch
      ? { capabilityEpoch: input.checkpoint.capabilityEpoch }
      : {}),
  });
}
