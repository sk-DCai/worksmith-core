import {
  type AttemptInterruptionCause,
  initialUIMessageLifecycleState,
  isResendSafeModelAttempt,
  isRetrySafeDispatchCertainty,
  parseDurableUiMessageChunk,
  transitionUIMessageLifecycle,
  type UIMessageLifecycleState,
} from '@worksmith/protocol';
import type { UIMessageChunk } from 'ai';

import { canonicalHash } from './canonical-hash.js';
import type {
  ModelAttempt,
  ModelAttemptBilling,
  ModelDispatchCertainty,
  ModelDispatchRecord,
  ModelStepResult,
  ProviderDescriptor,
  RunResumeState,
  TurnCheckpoint,
  TurnDurabilityPort,
} from './types.js';

export interface InMemoryAttemptRecord {
  readonly attemptId: string;
  readonly runId: string;
  readonly generation: number;
  readonly stepIndex: number;
  readonly inputHash: string;
  readonly attemptNumber: number;
  /**
   * The rung this attempt dispatched against when it is NOT the checkpoint's own
   * — a W4 source fallback, and nothing else. Absent means the checkpoint's
   * provider, which is what makes the field readable as "this attempt moved".
   */
  readonly provider?: ProviderDescriptor;
  readonly status: 'running' | 'completed' | 'interrupted';
  readonly dispatchStage: 'prepared' | ModelDispatchRecord['stage'];
  readonly billing?: ModelAttemptBilling;
  readonly certainty?: ModelDispatchCertainty;
  readonly result?: ModelStepResult;
  readonly reason?: string;
  readonly cause?: AttemptInterruptionCause;
  /** Generation created by the atomic reset transaction for this interruption. */
  readonly resetGeneration?: number;
}

export interface InMemoryResetRecord {
  readonly runId: string;
  readonly generation: number;
  readonly reason: 'interrupted_generation' | 'retry';
}

export interface InMemoryChunkRecord {
  readonly runId: string;
  readonly generation: number;
  readonly attemptId: string;
  readonly chunk: UIMessageChunk;
}

export interface InMemoryApprovalResolutionRecord {
  readonly runId: string;
  readonly resolutionId: string;
  readonly approvalId: string;
  readonly approved: boolean;
  readonly sourceGeneration: number;
  readonly sourceStepIndex: number;
  readonly checkpointRevision: number;
  readonly sourceInputHash: string;
  readonly sourceCheckpointHash: string;
  readonly responseMessageHash: string;
  readonly responseChunkHash: string;
  readonly nextCheckpointHash: string;
  readonly nextRevision: number;
}

export interface InMemoryTurnDurability extends TurnDurabilityPort {
  readonly checkpoints: readonly TurnCheckpoint[];
  readonly attempts: readonly InMemoryAttemptRecord[];
  readonly resets: readonly InMemoryResetRecord[];
  readonly chunks: readonly InMemoryChunkRecord[];
  readonly approvalResolutions: readonly InMemoryApprovalResolutionRecord[];
}

/** Hermetic transactional fake. Production adapters provide the same atomic boundaries. */
export function createInMemoryTurnDurability(): InMemoryTurnDurability {
  const checkpoints: TurnCheckpoint[] = [];
  const attempts: InMemoryAttemptRecord[] = [];
  const resets: InMemoryResetRecord[] = [];
  const chunks: InMemoryChunkRecord[] = [];
  const approvalResolutions: InMemoryApprovalResolutionRecord[] = [];
  // The protocol's AI-message lifecycle over every chunk this fake is handed,
  // per (run, generation) — the check the production store makes on every
  // append and again before a terminal envelope. Kept here because the FIRST
  // landing of the ask_user turn-yield passed every pin over this fake and
  // parked every real question run `outcome_unknown`: the runner never sealed
  // the yielded message, and this fake accepted the terminal checkpoint the
  // SQLite store refused. A fake that mirrors the invariant makes the loop's
  // pins see what the store sees.
  const streamLifecycles = new Map<string, UIMessageLifecycleState>();
  const lifecycleKey = (runId: string, generation: number) => `${runId}:${generation}`;

  return {
    get checkpoints() {
      return checkpoints;
    },
    get attempts() {
      return attempts;
    },
    get resets() {
      return resets;
    },
    get chunks() {
      return chunks;
    },
    get approvalResolutions() {
      return approvalResolutions;
    },
    async resumeRun(runId): Promise<RunResumeState> {
      let checkpoint = latestCheckpoint(checkpoints, runId);
      const unknown: string[] = [];
      const newlyInterrupted: number[] = [];
      for (let index = 0; index < attempts.length; index += 1) {
        const record = attempts[index];
        if (!record || record.runId !== runId) continue;
        if (record.status === 'running') {
          newlyInterrupted.push(index);
          const wasDispatched = record.dispatchStage === 'dispatched';
          const certainty = wasDispatched ? (record.certainty ?? 'unknown') : 'pre_acceptance';
          if (!isSafeCertainty(certainty)) unknown.push(record.attemptId);
          attempts[index] = Object.freeze({
            ...record,
            status: 'interrupted',
            certainty,
            billing: wasDispatched
              ? ({ status: 'unknown_after_interrupt' as const } satisfies ModelAttemptBilling)
              : ({ status: 'none' as const } satisfies ModelAttemptBilling),
            reason: wasDispatched
              ? 'worker interrupted after model dispatch'
              : 'worker interrupted before model dispatch',
          });
          continue;
        }
        if (record.status === 'interrupted' && !isSafeCertainty(record.certainty)) {
          unknown.push(record.attemptId);
        }
      }

      if (checkpoint) {
        const recoverable = attempts
          .map((record, index) => ({ record, index }))
          .filter(({ record }) =>
            needsRecoveryReset(record, runId, checkpoint as TurnCheckpoint, attempts)
          )
          .map(({ index }) => index);
        const resetIndexes = [...new Set([...newlyInterrupted, ...recoverable])];
        if (unknown.length === 0 && resetIndexes.length > 0) {
          checkpoint = appendReset(checkpoint, 'interrupted_generation', resetIndexes);
        }
      }
      return Object.freeze({
        checkpoint,
        outcomeUnknownAttemptIds: Object.freeze([...new Set(unknown)]),
      });
    },
    async saveInitialCheckpoint(checkpoint) {
      appendCheckpoint(checkpoint);
    },
    async beginModelAttempt(input): Promise<ModelAttempt> {
      // The production coordinator's rule, mirrored so a test double cannot
      // hide a retry whose input was never stored (the overflow arm did).
      if (latestCheckpoint(checkpoints, input.runId)?.inputHash !== input.inputHash) {
        throw new Error('Attempt input does not match checkpoint');
      }
      const attemptNumber =
        attempts.filter(
          (record) => record.runId === input.runId && record.stepIndex === input.stepIndex
        ).length + 1;
      const attemptId = `${input.runId}:step:${input.stepIndex}:attempt:${attemptNumber}`;
      attempts.push(
        Object.freeze({
          attemptId,
          ...input,
          attemptNumber,
          status: 'running',
          dispatchStage: 'prepared',
        })
      );
      return Object.freeze({
        attemptId,
        attemptNumber,
        generation: input.generation,
      });
    },
    async recordModelDispatch(attemptId, dispatch) {
      const index = attemptIndex(attemptId);
      const record = attempts[index];
      if (record?.status !== 'running') {
        throw new Error(`model attempt is not running: ${attemptId}`);
      }
      if (record.dispatchStage === 'dispatched') {
        if (record.certainty !== dispatch.certainty) {
          throw new Error('model dispatch marker conflicts with the durable certainty');
        }
        return;
      }
      attempts[index] = Object.freeze({
        ...record,
        dispatchStage: dispatch.stage,
        certainty: dispatch.certainty,
      });
    },
    async commitModelAttempt(input) {
      const index = attemptIndex(input.attemptId);
      const record = attempts[index];
      if (record?.status !== 'running' || record.dispatchStage !== 'dispatched') {
        throw new Error(`model attempt was not durably dispatched: ${input.attemptId}`);
      }
      const frozenCheckpoint = validateCheckpoint(input.nextCheckpoint);
      assertTerminalCheckpointSealsStream(frozenCheckpoint);
      const completed = Object.freeze({
        ...record,
        status: 'completed' as const,
        billing: freezeBilling(input.billing),
        result: freezeStepResult(input.result),
      });
      // Mutation begins only after every input has been validated/cloned.
      attempts[index] = completed;
      checkpoints.push(frozenCheckpoint);
    },
    async interruptModelAttempt(input) {
      const index = attemptIndex(input.attemptId);
      const record = attempts[index];
      if (record?.status !== 'running') {
        throw new Error(`model attempt is not running: ${input.attemptId}`);
      }
      attempts[index] = Object.freeze({
        ...record,
        status: 'interrupted',
        reason: input.reason,
        cause: input.cause,
        certainty: input.certainty,
        billing: freezeBilling(input.billing),
      });
    },
    async failModelAttemptAndRun(input) {
      const index = attemptIndex(input.attemptId);
      const record = attempts[index];
      if (record?.status !== 'running') {
        throw new Error(`model attempt is not running: ${input.attemptId}`);
      }
      attempts[index] = Object.freeze({
        ...record,
        status: 'interrupted',
        reason: input.reason,
        cause: input.cause,
        certainty: input.certainty,
        billing: freezeBilling(input.billing),
      });
    },
    async advanceGenerationAndReset({ checkpoint, reason, replacement }) {
      // The store's staleness rule: only the CURRENT checkpoint may be advanced.
      const current = latestCheckpoint(checkpoints, checkpoint.runId);
      if (
        current === null ||
        (await canonicalHash(current)) !== (await canonicalHash(checkpoint))
      ) {
        throw new Error('Retry checkpoint is stale');
      }
      if (
        replacement !== undefined &&
        (replacement.runId !== checkpoint.runId || replacement.stepIndex !== checkpoint.stepIndex)
      ) {
        throw new Error('Replacement checkpoint is for another step');
      }
      const resetAttempt = attempts
        .map((record, index) => ({ record, index }))
        .reverse()
        .find(
          ({ record }) =>
            record.runId === checkpoint.runId &&
            record.stepIndex === checkpoint.stepIndex &&
            record.generation === checkpoint.generation &&
            record.status === 'interrupted' &&
            isResendable(record, checkpoint) &&
            record.resetGeneration === undefined
        );
      if (!resetAttempt) throw new Error('generation reset requires a retry-safe attempt');
      return appendReset(
        {
          ...(replacement ?? checkpoint),
          revision: checkpoint.revision,
          generation: checkpoint.generation,
        },
        reason,
        [resetAttempt.index]
      );
    },
    async applyApprovalResolution(input) {
      const binding = await approvalResolutionBinding(input);
      const alreadyApplied = approvalResolutions.find(
        (record) => record.resolutionId === input.resolutionId
      );
      if (alreadyApplied) {
        if (!sameApprovalResolutionBinding(alreadyApplied, binding)) {
          throw new Error('approval resolution id is bound to different immutable input');
        }
        const appliedCheckpoint = checkpoints.find(
          (checkpoint) =>
            checkpoint.runId === alreadyApplied.runId &&
            checkpoint.revision === alreadyApplied.nextRevision
        );
        if (!appliedCheckpoint) throw new Error('applied approval checkpoint is unavailable');
        return appliedCheckpoint;
      }

      const current = latestCheckpoint(checkpoints, input.checkpoint.runId);
      if (!current || JSON.stringify(current) !== JSON.stringify(input.checkpoint)) {
        throw new Error('approval resolution references a stale checkpoint');
      }
      const suspension = input.checkpoint.terminalSuspension;
      if (
        suspension?.kind !== 'approval' ||
        !suspension.approvalId ||
        input.responseChunk.type !== 'tool-approval-response' ||
        input.responseChunk.approvalId !== suspension.approvalId
      ) {
        throw new Error('approval resolution does not match the suspended checkpoint');
      }
      if (
        input.nextCheckpoint.runId !== input.checkpoint.runId ||
        input.nextCheckpoint.revision !== input.checkpoint.revision + 1 ||
        input.nextCheckpoint.generation !== input.checkpoint.generation ||
        input.nextCheckpoint.stepIndex !== input.checkpoint.stepIndex ||
        input.nextCheckpoint.terminalSuspension !== undefined ||
        input.nextCheckpoint.messages.length !== input.checkpoint.messages.length + 1 ||
        JSON.stringify(input.nextCheckpoint.messages.at(-1)) !==
          JSON.stringify(input.responseMessage)
      ) {
        throw new Error('approval resolution checkpoint did not advance exactly once');
      }
      const expectedResponseMessage = {
        role: 'tool',
        content: [
          {
            type: 'tool-approval-response',
            approvalId: input.responseChunk.approvalId,
            approved: input.responseChunk.approved,
            ...(input.responseChunk.reason === undefined
              ? {}
              : { reason: input.responseChunk.reason }),
            ...(input.responseChunk.providerExecuted === undefined
              ? {}
              : { providerExecuted: input.responseChunk.providerExecuted }),
          },
        ],
      };
      if (JSON.stringify(input.responseMessage) !== JSON.stringify(expectedResponseMessage)) {
        throw new Error('approval response message and chunk disagree');
      }
      const frozenCheckpoint = validateCheckpoint(input.nextCheckpoint);
      const frozenChunk = Object.freeze(
        structuredClone({
          runId: input.checkpoint.runId,
          generation: input.checkpoint.generation,
          attemptId: `approval:${input.resolutionId}`,
          chunk: input.responseChunk,
        })
      );
      const frozenResolution = Object.freeze(binding);
      // The resolution's response chunk joins a stream only where one exists:
      // a fake runner that streamed nothing has no lifecycle for it to answer.
      const streamed = streamLifecycles.has(
        lifecycleKey(frozenChunk.runId, frozenChunk.generation)
      );
      const advancedLifecycle = streamed ? transitionStreamLifecycle(frozenChunk) : undefined;
      // Mutation starts only after the complete transaction input is validated.
      checkpoints.push(frozenCheckpoint);
      chunks.push(frozenChunk);
      approvalResolutions.push(frozenResolution);
      if (advancedLifecycle !== undefined) {
        streamLifecycles.set(
          lifecycleKey(frozenChunk.runId, frozenChunk.generation),
          advancedLifecycle
        );
      }
      return frozenCheckpoint;
    },
    async writeChunk(input) {
      const frozen = Object.freeze(structuredClone(input));
      const advancedLifecycle = transitionStreamLifecycle(frozen);
      chunks.push(frozen);
      streamLifecycles.set(lifecycleKey(frozen.runId, frozen.generation), advancedLifecycle);
    },
  };

  /** The lifecycle after this chunk, or the store's refusal as a thrown error. */
  function transitionStreamLifecycle(record: InMemoryChunkRecord): UIMessageLifecycleState {
    const key = lifecycleKey(record.runId, record.generation);
    const state = streamLifecycles.get(key) ?? initialUIMessageLifecycleState();
    const transition = transitionUIMessageLifecycle(
      state,
      parseDurableUiMessageChunk(record.chunk)
    );
    if (!transition.success) {
      throw new Error(`AI message chunk lifecycle is invalid: ${transition.reason}`);
    }
    return transition.state;
  }

  /**
   * The store's terminal invariant: a run that STREAMED in this generation may
   * only end once its message lifecycle has (a `finish`, `error` or `abort`
   * chunk). A generation that wrote no chunks is a fake runner's, and is left
   * alone — the invariant is about the stream, not about the checkpoint.
   */
  function assertTerminalCheckpointSealsStream(checkpoint: TurnCheckpoint): void {
    const terminal =
      checkpoint.terminalError !== undefined || checkpoint.terminalFinishReason !== undefined;
    if (!terminal) return;
    const lifecycle = streamLifecycles.get(lifecycleKey(checkpoint.runId, checkpoint.generation));
    if (lifecycle !== undefined && !lifecycle.terminal) {
      throw new Error('Durable terminal arrived before the AI message lifecycle completed');
    }
  }

  function appendReset(
    checkpoint: TurnCheckpoint,
    reason: InMemoryResetRecord['reason'],
    resetAttemptIndexes: readonly number[] = []
  ): TurnCheckpoint {
    const advanced = validateCheckpoint({
      ...checkpoint,
      revision: checkpoint.revision + 1,
      generation: checkpoint.generation + 1,
    });
    const resetAttempts = resetAttemptIndexes.map((index) => {
      const record = attempts[index];
      if (record?.status !== 'interrupted') {
        throw new Error('reset transaction references a non-interrupted attempt');
      }
      if (!isResendable(record, checkpoint)) {
        throw new Error('reset transaction references an outcome-unknown attempt');
      }
      return { index, record: Object.freeze({ ...record, resetGeneration: advanced.generation }) };
    });
    // The attempt recovery marker, generation checkpoint, and reset event are
    // one fake transaction. Production adapters must preserve this boundary.
    for (const { index, record } of resetAttempts) attempts[index] = record;
    checkpoints.push(advanced);
    resets.push(
      Object.freeze({ runId: checkpoint.runId, generation: advanced.generation, reason })
    );
    return advanced;
  }

  function appendCheckpoint(checkpoint: TurnCheckpoint): void {
    checkpoints.push(validateCheckpoint(checkpoint));
  }

  function validateCheckpoint(checkpoint: TurnCheckpoint): TurnCheckpoint {
    const existing = checkpoints.find(
      (item) => item.runId === checkpoint.runId && item.revision === checkpoint.revision
    );
    const frozen = freezeCheckpoint(checkpoint);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(frozen)) {
        throw new Error(
          `immutable checkpoint conflict for ${checkpoint.runId}:${checkpoint.revision}`
        );
      }
      throw new Error(`duplicate checkpoint append for ${checkpoint.runId}:${checkpoint.revision}`);
    }
    return frozen;
  }

  function attemptIndex(attemptId: string): number {
    const index = attempts.findIndex((record) => record.attemptId === attemptId);
    if (index < 0) throw new Error(`unknown model attempt: ${attemptId}`);
    return index;
  }
}

async function approvalResolutionBinding(input: {
  readonly checkpoint: TurnCheckpoint;
  readonly resolutionId: string;
  readonly responseMessage: Parameters<
    TurnDurabilityPort['applyApprovalResolution']
  >[0]['responseMessage'];
  readonly responseChunk: UIMessageChunk;
  readonly nextCheckpoint: TurnCheckpoint;
}): Promise<InMemoryApprovalResolutionRecord> {
  const suspension = input.checkpoint.terminalSuspension;
  if (
    suspension?.kind !== 'approval' ||
    !suspension.approvalId ||
    input.responseChunk.type !== 'tool-approval-response'
  ) {
    throw new Error('approval resolution transaction is structurally invalid');
  }
  return {
    runId: input.checkpoint.runId,
    resolutionId: input.resolutionId,
    approvalId: suspension.approvalId,
    approved: input.responseChunk.approved,
    sourceGeneration: input.checkpoint.generation,
    sourceStepIndex: input.checkpoint.stepIndex,
    checkpointRevision: input.checkpoint.revision,
    sourceInputHash: input.checkpoint.inputHash,
    sourceCheckpointHash: await canonicalHash(input.checkpoint),
    responseMessageHash: await canonicalHash(input.responseMessage),
    responseChunkHash: await canonicalHash(input.responseChunk),
    nextCheckpointHash: await canonicalHash(input.nextCheckpoint),
    nextRevision: input.nextCheckpoint.revision,
  };
}

function sameApprovalResolutionBinding(
  left: InMemoryApprovalResolutionRecord,
  right: InMemoryApprovalResolutionRecord
): boolean {
  return (
    left.runId === right.runId &&
    left.resolutionId === right.resolutionId &&
    left.approvalId === right.approvalId &&
    left.approved === right.approved &&
    left.sourceGeneration === right.sourceGeneration &&
    left.sourceStepIndex === right.sourceStepIndex &&
    left.checkpointRevision === right.checkpointRevision &&
    left.sourceInputHash === right.sourceInputHash &&
    left.sourceCheckpointHash === right.sourceCheckpointHash &&
    left.responseMessageHash === right.responseMessageHash &&
    left.responseChunkHash === right.responseChunkHash &&
    left.nextCheckpointHash === right.nextCheckpointHash &&
    left.nextRevision === right.nextRevision
  );
}

function isSafeCertainty(certainty: ModelDispatchCertainty | undefined): boolean {
  return isRetrySafeDispatchCertainty(certainty);
}

/**
 * The store's rule for an interrupted attempt the loop re-sends (L1-7b, CL-348):
 * a retry-safe certainty, or a resend-safe route (L1-6's `isResendSafeModelAttempt`),
 * where an unknown outcome costs only tokens.
 */
function isResendable(
  record: {
    readonly dispatchStage: string;
    readonly certainty?: ModelDispatchCertainty;
    readonly provider?: { readonly providerId: string };
  },
  checkpoint: TurnCheckpoint
): boolean {
  return isResendSafeModelAttempt({
    dispatchStage: record.dispatchStage,
    dispatchCertainty: record.certainty,
    providerId: (record.provider ?? checkpoint.provider).providerId,
  });
}

function needsRecoveryReset(
  record: InMemoryAttemptRecord,
  runId: string,
  checkpoint: TurnCheckpoint,
  attempts: readonly InMemoryAttemptRecord[]
): boolean {
  if (
    record.runId !== runId ||
    record.status !== 'interrupted' ||
    record.resetGeneration !== undefined ||
    record.stepIndex !== checkpoint.stepIndex ||
    record.generation !== checkpoint.generation
  ) {
    return false;
  }
  return !attempts.some(
    (candidate) =>
      candidate.runId === record.runId &&
      candidate.stepIndex === record.stepIndex &&
      candidate.attemptNumber > record.attemptNumber
  );
}

function latestCheckpoint(
  checkpoints: readonly TurnCheckpoint[],
  runId: string
): TurnCheckpoint | null {
  return [...checkpoints].reverse().find((checkpoint) => checkpoint.runId === runId) ?? null;
}

function freezeCheckpoint(checkpoint: TurnCheckpoint): TurnCheckpoint {
  return Object.freeze({
    ...structuredClone(checkpoint),
    messages: Object.freeze(structuredClone(checkpoint.messages)),
    activeTools: Object.freeze([...checkpoint.activeTools]),
    steps: Object.freeze(structuredClone(checkpoint.steps)),
    uiMessages: Object.freeze(structuredClone(checkpoint.uiMessages)),
  });
}

function freezeBilling(billing: ModelAttemptBilling): ModelAttemptBilling {
  return Object.freeze(structuredClone(billing));
}

function freezeStepResult(result: ModelStepResult): ModelStepResult {
  return Object.freeze(structuredClone(result));
}
