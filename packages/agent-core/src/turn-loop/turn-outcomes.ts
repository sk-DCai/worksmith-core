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

import type { ModelMessage } from 'ai';

import { err, type Result } from '../shared/result.js';
import {
  ATTEMPT_SPEND_REFUSAL_REASON,
  type AttemptSpendRefusal,
} from './attempt-spend-checkpoint.js';
import type { CapabilityEpoch } from './capability-epoch.js';
import { MODEL_INTERRUPTION_REASON, type ModelInterruptionCause } from './model-dispatch-error.js';
import {
  PRE_ACCEPTANCE_REJECTION_REASON,
  type PreAcceptanceRejection,
} from './pre-acceptance-rejection.js';
import { safeTurnError } from './safe-errors.js';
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

/**
 * RUN-END-2 (CL-1155): what a step whose NEXT checkpoint could not be built
 * (its context assembly threw) commits, and the error the turn then ends with.
 * The fallback skips assembly, so it records the step as it ran.
 *  - A pending approval keeps its suspension and ends nothing else: the card
 *    still waits, and the loop suspends as it would have.
 *  - A step the loop was already ending (an error, a yield, an answer) ends
 *    as before, terminal with the build's own error.
 *  - A step that would have CONTINUED commits with no terminal, as the step
 *    limit's does, and the turn ends `step_preparation_failed`: the runtime
 *    parks a job with Continue, which resumes from this checkpoint.
 */
export async function failedStepPreparation(input: {
  readonly checkpoint: TurnCheckpoint;
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly messages: readonly ModelMessage[];
  readonly steps: TurnCheckpoint['steps'];
  readonly uiMessages: TurnCheckpoint['uiMessages'];
  readonly availableToolNames: readonly string[];
  readonly capabilityEpoch: CapabilityEpoch;
  readonly error: RunAgentTurnError;
  readonly ending: StepEnding;
}): Promise<{ readonly checkpoint: TurnCheckpoint; readonly error?: RunAgentTurnError }> {
  const { terminalSuspension, terminalError, terminalFinishReason } = input.ending;
  const continuing = !terminalSuspension && !terminalError && !terminalFinishReason;
  const fallback = await buildCheckpoint({
    ports: input.ports,
    runId: input.checkpoint.runId,
    inputMessageId: input.turn.inputMessageId,
    revision: input.checkpoint.revision + 1,
    generation: input.checkpoint.generation,
    stepIndex: input.checkpoint.stepIndex + 1,
    provider: input.checkpoint.provider,
    instructions: input.checkpoint.instructions,
    runtimeContext: input.checkpoint.runtimeContext,
    toolDefinitionHash: input.checkpoint.toolDefinitionHash,
    maxOutputTokens: input.checkpoint.maxOutputTokens,
    maxSteps: input.checkpoint.maxSteps,
    messages: input.messages,
    steps: input.steps,
    uiMessages: input.uiMessages,
    availableToolNames: input.availableToolNames,
    capabilityEpoch: input.capabilityEpoch,
    ...(terminalSuspension
      ? { terminalSuspension }
      : continuing
        ? {}
        : { terminalError: input.error }),
    skipAssembly: true,
  });
  if (!fallback.ok) throw fallback.error;
  if (terminalSuspension) return { checkpoint: fallback.value };
  return {
    checkpoint: fallback.value,
    error: continuing ? safeTurnError('step_preparation_failed') : input.error,
  };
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
