// How a turn ENDS, and how it says so — the terminal half of `runAgentTurn`.
//
// Split out of the loop because these are a different kind of code from the
// loop itself. The loop decides what to do NEXT; everything here decides what a
// turn that is already over becomes: the durable interruption reason, the result
// a resumed terminal checkpoint replays, the checkpoint written when context
// assembly itself failed, and the suspension envelope. They share one property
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

export async function fallbackCompletedCheckpoint(input: {
  readonly checkpoint: TurnCheckpoint;
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly messages: readonly ModelMessage[];
  readonly steps: TurnCheckpoint['steps'];
  readonly uiMessages: TurnCheckpoint['uiMessages'];
  readonly availableToolNames: readonly string[];
  readonly capabilityEpoch: CapabilityEpoch;
  readonly error: RunAgentTurnError;
}): Promise<TurnCheckpoint> {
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
    terminalError: input.error,
    skipAssembly: true,
  });
  if (!fallback.ok) throw fallback.error;
  return fallback.value;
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
