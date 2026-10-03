import type { ModelMessage, UIMessageChunk } from 'ai';
import { describe, expect, it } from 'vitest';

import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { advanceCheckpointForApproval } from '../turn-checkpoint.js';
import type { TurnCheckpoint } from '../types.js';

const APPROVAL_ID = 'A'.repeat(40);

function approvalCheckpoint(): TurnCheckpoint {
  return {
    runId: 'run-1',
    inputMessageId: 'input-1',
    revision: 0,
    generation: 0,
    stepIndex: 1,
    inputHash: `sha256:${'a'.repeat(64)}`,
    provider: {
      providerId: 'openai',
      modelId: 'test/model',
      keyReference: 'keychain:provider:test',
      options: {},
    },
    instructions: 'test',
    runtimeContext: {
      agentId: 'agent-1',
      userId: 'user-1',
      conversationId: 'conversation-1',
    },
    toolDefinitionHash: `sha256:${'b'.repeat(64)}`,
    maxOutputTokens: 128,
    maxSteps: 10,
    messages: [{ role: 'user', content: 'test' }],
    activeTools: ['lookup'],
    steps: [],
    uiMessages: [],
    terminalSuspension: {
      kind: 'approval',
      approvalId: APPROVAL_ID,
      toolName: 'lookup',
      toolCallId: 'call-1',
    },
  };
}

function executionCheckpoint(): TurnCheckpoint {
  const { terminalSuspension: _terminalSuspension, ...checkpoint } = approvalCheckpoint();
  return { ...checkpoint, stepIndex: 0 };
}

async function approvalTransaction(checkpoint: TurnCheckpoint, approved: boolean, reason?: string) {
  const responseChunk: UIMessageChunk = {
    type: 'tool-approval-response',
    approvalId: APPROVAL_ID,
    approved,
    ...(reason === undefined ? {} : { reason }),
  };
  const responseMessage: ModelMessage = {
    role: 'tool',
    content: [
      {
        type: 'tool-approval-response',
        approvalId: APPROVAL_ID,
        approved,
        ...(reason === undefined ? {} : { reason }),
      },
    ],
  };
  return {
    checkpoint,
    resolutionId: 'resolution-1',
    responseMessage,
    responseChunk,
    nextCheckpoint: await advanceCheckpointForApproval(checkpoint, responseMessage),
  };
}

describe('in-memory approval durability', () => {
  it('returns the cached checkpoint for an exact resolution transaction replay', async () => {
    const durability = createInMemoryTurnDurability();
    const checkpoint = approvalCheckpoint();
    await durability.saveInitialCheckpoint(checkpoint);
    const transaction = await approvalTransaction(checkpoint, true);

    const first = await durability.applyApprovalResolution(transaction);
    const duplicate = await durability.applyApprovalResolution(transaction);

    expect(duplicate).toBe(first);
    expect(durability.approvalResolutions).toHaveLength(1);
    expect(durability.checkpoints).toHaveLength(2);
    expect(durability.chunks).toHaveLength(1);
    expect(durability.approvalResolutions[0]).toMatchObject({
      approved: true,
      sourceGeneration: 0,
      sourceStepIndex: 1,
      checkpointRevision: 0,
      sourceInputHash: checkpoint.inputHash,
      sourceCheckpointHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      responseMessageHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      responseChunkHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      nextCheckpointHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
  });

  it('hard-conflicts contradictory approve then deny reuse of a resolution id', async () => {
    const durability = createInMemoryTurnDurability();
    const checkpoint = approvalCheckpoint();
    await durability.saveInitialCheckpoint(checkpoint);
    await durability.applyApprovalResolution(await approvalTransaction(checkpoint, true));

    await expect(
      durability.applyApprovalResolution(
        await approvalTransaction(checkpoint, false, 'decision changed')
      )
    ).rejects.toThrow('different immutable input');
    expect(durability.approvalResolutions).toHaveLength(1);
    expect(durability.checkpoints).toHaveLength(2);
    expect(durability.chunks).toHaveLength(1);
  });

  it('hard-conflicts changed response and checkpoint payloads for one resolution id', async () => {
    const durability = createInMemoryTurnDurability();
    const checkpoint = approvalCheckpoint();
    await durability.saveInitialCheckpoint(checkpoint);
    const original = await approvalTransaction(checkpoint, true);
    await durability.applyApprovalResolution(original);

    const changedResponse = await approvalTransaction(checkpoint, true, 'changed response');
    await expect(durability.applyApprovalResolution(changedResponse)).rejects.toThrow(
      'different immutable input'
    );
    await expect(
      durability.applyApprovalResolution({
        ...original,
        nextCheckpoint: { ...original.nextCheckpoint, instructions: 'changed checkpoint' },
      })
    ).rejects.toThrow('different immutable input');
    const changedSource = {
      ...checkpoint,
      revision: checkpoint.revision + 10,
      inputHash: `sha256:${'c'.repeat(64)}`,
    };
    await expect(
      durability.applyApprovalResolution(await approvalTransaction(changedSource, true))
    ).rejects.toThrow('different immutable input');
    expect(durability.approvalResolutions).toHaveLength(1);
    expect(durability.checkpoints).toHaveLength(2);
    expect(durability.chunks).toHaveLength(1);
  });
});

describe('in-memory model dispatch recovery', () => {
  it('resets a crashed prepared attempt because provider dispatch never occurred', async () => {
    const durability = createInMemoryTurnDurability();
    const checkpoint = executionCheckpoint();
    await durability.saveInitialCheckpoint(checkpoint);
    await durability.beginModelAttempt({
      runId: checkpoint.runId,
      generation: checkpoint.generation,
      stepIndex: checkpoint.stepIndex,
      inputHash: checkpoint.inputHash,
    });

    const resumed = await durability.resumeRun(checkpoint.runId);

    expect(resumed.outcomeUnknownAttemptIds).toEqual([]);
    expect(resumed.checkpoint?.generation).toBe(1);
    expect(durability.resets).toEqual([
      { runId: checkpoint.runId, generation: 1, reason: 'interrupted_generation' },
    ]);
    expect(durability.attempts[0]).toMatchObject({
      status: 'interrupted',
      dispatchStage: 'prepared',
      certainty: 'pre_acceptance',
      billing: { status: 'none' },
      resetGeneration: 1,
    });
  });

  it.each([
    'dispatched',
    'accepted',
    'partial',
  ] as const)('does not reset a crashed %s attempt with an uncertain provider outcome', async (state) => {
    const durability = createInMemoryTurnDurability();
    const checkpoint = executionCheckpoint();
    await durability.saveInitialCheckpoint(checkpoint);
    const attempt = await durability.beginModelAttempt({
      runId: checkpoint.runId,
      generation: checkpoint.generation,
      stepIndex: checkpoint.stepIndex,
      inputHash: checkpoint.inputHash,
    });
    await durability.recordModelDispatch(attempt.attemptId, {
      stage: 'dispatched',
      certainty: 'unknown',
    });
    if (state !== 'dispatched') {
      await durability.interruptModelAttempt({
        attemptId: attempt.attemptId,
        reason: 'provider outcome uncertain',
        cause: { kind: 'unknown' },
        certainty: state,
        billing: { status: 'unknown_after_interrupt' },
      });
    }

    const resumed = await durability.resumeRun(checkpoint.runId);

    expect(resumed.outcomeUnknownAttemptIds).toEqual([attempt.attemptId]);
    expect(resumed.checkpoint?.generation).toBe(0);
    expect(durability.resets).toEqual([]);
    expect(durability.attempts[0]?.resetGeneration).toBeUndefined();
  });

  it.each([
    'provider_idempotent',
    'reconciled',
  ] as const)('allows a generation reset after %s retry authorization', async (certainty) => {
    const durability = createInMemoryTurnDurability();
    const checkpoint = executionCheckpoint();
    await durability.saveInitialCheckpoint(checkpoint);
    const attempt = await durability.beginModelAttempt({
      runId: checkpoint.runId,
      generation: checkpoint.generation,
      stepIndex: checkpoint.stepIndex,
      inputHash: checkpoint.inputHash,
    });
    await durability.recordModelDispatch(attempt.attemptId, {
      stage: 'dispatched',
      certainty,
    });

    const resumed = await durability.resumeRun(checkpoint.runId);

    expect(resumed.outcomeUnknownAttemptIds).toEqual([]);
    expect(resumed.checkpoint?.generation).toBe(1);
    expect(durability.resets).toHaveLength(1);
    expect(durability.attempts[0]?.resetGeneration).toBe(1);
  });

  it('does not reset a safe prepared attempt while another attempt remains outcome-unknown', async () => {
    const durability = createInMemoryTurnDurability();
    const checkpoint = executionCheckpoint();
    await durability.saveInitialCheckpoint(checkpoint);
    const accepted = await durability.beginModelAttempt({
      runId: checkpoint.runId,
      generation: checkpoint.generation,
      stepIndex: checkpoint.stepIndex,
      inputHash: checkpoint.inputHash,
    });
    await durability.recordModelDispatch(accepted.attemptId, {
      stage: 'dispatched',
      certainty: 'unknown',
    });
    await durability.interruptModelAttempt({
      attemptId: accepted.attemptId,
      reason: 'accepted outcome uncertain',
      cause: { kind: 'unknown' },
      certainty: 'accepted',
      billing: { status: 'unknown_after_interrupt' },
    });
    const prepared = await durability.beginModelAttempt({
      runId: checkpoint.runId,
      generation: checkpoint.generation,
      stepIndex: checkpoint.stepIndex,
      inputHash: checkpoint.inputHash,
    });

    const resumed = await durability.resumeRun(checkpoint.runId);

    expect(resumed.outcomeUnknownAttemptIds).toEqual([accepted.attemptId]);
    expect(durability.resets).toEqual([]);
    const recoveredPrepared = durability.attempts.find(
      (attempt) => attempt.attemptId === prepared.attemptId
    );
    expect(recoveredPrepared).toMatchObject({
      status: 'interrupted',
      certainty: 'pre_acceptance',
    });
    expect(recoveredPrepared?.resetGeneration).toBeUndefined();
  });
});

// L1-7b (CL-348): the double mirrors the store's route rule. A dispatch whose
// transport failed is interrupted with an unknown outcome; on a resend-safe route
// (own-key Bedrock, a local model) the loop may re-send it from the checkpoint.
describe('in-memory durability, a re-send after a transport failure', () => {
  const descriptor = { modelId: 'test/model', keyReference: 'keychain:provider:test', options: {} };
  const routes: Record<'bedrock' | 'ollama' | 'openai', TurnCheckpoint['provider']> = {
    bedrock: { ...descriptor, providerId: 'bedrock' },
    ollama: { ...descriptor, providerId: 'ollama' },
    openai: { ...descriptor, providerId: 'openai' },
  };
  it.each([
    ['bedrock', true],
    ['ollama', true],
    ['openai', false],
  ] as const)('an unknown %s dispatch may be re-sent: %s', async (providerId, resendable) => {
    const durability = createInMemoryTurnDurability();
    const checkpoint: TurnCheckpoint = {
      ...executionCheckpoint(),
      provider: routes[providerId],
    };
    await durability.saveInitialCheckpoint(checkpoint);
    const attempt = await durability.beginModelAttempt({
      runId: checkpoint.runId,
      generation: checkpoint.generation,
      stepIndex: checkpoint.stepIndex,
      inputHash: checkpoint.inputHash,
    });
    await durability.recordModelDispatch(attempt.attemptId, {
      stage: 'dispatched',
      certainty: 'unknown',
    });
    await durability.interruptModelAttempt({
      attemptId: attempt.attemptId,
      reason: 'transport failed before any model output',
      cause: { kind: 'transport_error', code: 'ECONNRESET' },
      certainty: 'unknown',
      billing: { status: 'unknown_after_interrupt' },
    });
    const reset = durability.advanceGenerationAndReset({ checkpoint, reason: 'retry' });
    if (resendable) await expect(reset).resolves.toMatchObject({ generation: 1 });
    else await expect(reset).rejects.toThrow();
  });
});
