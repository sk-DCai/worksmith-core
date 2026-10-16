/**
 * Resuming a turn that stopped at an approval card.
 *
 * WHY THIS IS ITS OWN MODULE. `runAgentTurn` is the dispatch loop: prepare,
 * dispatch, settle, advance. Picking a suspended run back up is a different
 * job with a different failure mode — it reads a durable resolution somebody
 * wrote minutes or restarts later, revalidates it against the suspension it
 * claims to answer, and rebuilds the checkpoint the SDK re-executes the paused
 * call from. Keeping it beside the loop meant every edit to the loop had to
 * read past it (and the loop had passed its 800-line ceiling).
 *
 * The chunk half of the same resume — the synthetic lifecycle prefix a RESET
 * generation replays — lives in `approval-resume-chunks.ts`. This is the
 * checkpoint half.
 */

import { runtimeIdSchema, uiMessageChunkSchema } from '@worksmith/protocol';
import type { ModelMessage, UIMessage, UIMessageChunk } from 'ai';
import { z } from 'zod';

import { err, ok, type Result } from '../shared/result.js';
import { mergeTrailingToolMessages } from './approval-resume-chunks.js';
import { sanitizeDurableModelValue } from './model-step-sanitizer.js';
import { invalidTurn, safeTurnError } from './safe-errors.js';
import { advanceCheckpointForApproval } from './turn-checkpoint.js';
import type { RunAgentTurnError, RunAgentTurnPorts, TurnCheckpoint } from './types.js';

const approvalResolutionSchema = z
  .object({
    resolutionId: runtimeIdSchema,
    approvalId: runtimeIdSchema,
    toolCallId: runtimeIdSchema,
    approved: z.boolean(),
    reason: z.string().optional(),
  })
  .strict();

/**
 * The suspended assistant message whose answered call still needs SDK replay.
 * Automatic approvals/denials carry a response AND a settled result in live
 * history; replaying those would treat an already closed step as still open.
 * Only a matching result proves settlement. Unmatched responses retain the
 * existing fail-closed replay path rather than assuming an effect completed.
 */
export function approvalResumeUiMessage(
  checkpoint: Pick<TurnCheckpoint, 'messages' | 'privateUiMessage' | 'uiMessages'>
): UIMessage | undefined {
  const lastMessage = mergeTrailingToolMessages(checkpoint.messages).at(-1);
  if (lastMessage?.role !== 'tool' || !Array.isArray(lastMessage.content)) return undefined;
  const callByApprovalId = new Map<string, string>();
  const settledCalls = new Set<string>();
  for (const message of checkpoint.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (message.role === 'assistant' && part.type === 'tool-approval-request') {
        callByApprovalId.set(part.approvalId, part.toolCallId);
        // A reused call id cannot borrow a result from before this request.
        settledCalls.delete(part.toolCallId);
      }
      if (message.role === 'tool' && part.type === 'tool-result') {
        settledCalls.add(part.toolCallId);
      }
    }
  }
  const needsReplay = lastMessage.content.some((part) => {
    if (part.type !== 'tool-approval-response') return false;
    const toolCallId = callByApprovalId.get(part.approvalId);
    return toolCallId === undefined || !settledCalls.has(toolCallId);
  });
  if (!needsReplay) return undefined;
  const lastUiMessage = checkpoint.privateUiMessage ?? checkpoint.uiMessages.at(-1);
  return lastUiMessage?.role === 'assistant' ? lastUiMessage : undefined;
}

export async function resumeApprovalIfResolved(
  checkpoint: TurnCheckpoint,
  ports: RunAgentTurnPorts
): Promise<Result<TurnCheckpoint, RunAgentTurnError>> {
  const suspension = checkpoint.terminalSuspension;
  if (suspension?.kind !== 'approval' || !suspension.approvalId || !ports.approvalResolution) {
    return ok(checkpoint);
  }
  let rawResolution: unknown | null;
  try {
    rawResolution = await ports.approvalResolution.getResolution({
      runId: checkpoint.runId,
      approvalId: suspension.approvalId,
      toolCallId: suspension.toolCallId,
    });
  } catch {
    return err(safeTurnError('tool_lifecycle_failed'));
  }
  if (rawResolution === null) return ok(checkpoint);
  const resolution = approvalResolutionSchema.safeParse(rawResolution);
  if (
    !resolution.success ||
    resolution.data.approvalId !== suspension.approvalId ||
    resolution.data.toolCallId !== suspension.toolCallId
  ) {
    return err(invalidTurn(ports.logger, 'approval_resolution_mismatch'));
  }
  const responseChunk = uiMessageChunkSchema.safeParse({
    type: 'tool-approval-response',
    approvalId: resolution.data.approvalId,
    approved: resolution.data.approved,
    ...(resolution.data.reason === undefined ? {} : { reason: resolution.data.reason }),
  });
  if (!responseChunk.success) return err(invalidTurn(ports.logger, 'approval_response_invalid'));
  const safeResponseChunk = uiMessageChunkSchema.safeParse(
    sanitizeDurableModelValue(responseChunk.data)
  );
  if (!safeResponseChunk.success || safeResponseChunk.data.type !== 'tool-approval-response') {
    return err(invalidTurn(ports.logger, 'approval_response_invalid'));
  }
  const responseMessage: ModelMessage = {
    role: 'tool',
    content: [
      {
        type: 'tool-approval-response',
        approvalId: resolution.data.approvalId,
        approved: resolution.data.approved,
        ...(safeResponseChunk.data.reason === undefined
          ? {}
          : { reason: safeResponseChunk.data.reason }),
      },
    ],
  };
  const nextCheckpoint = await advanceCheckpointForApproval(checkpoint, responseMessage);
  try {
    return ok(
      await ports.turnDurability.applyApprovalResolution({
        checkpoint,
        resolutionId: resolution.data.resolutionId,
        responseMessage,
        responseChunk: safeResponseChunk.data as UIMessageChunk,
        nextCheckpoint,
      })
    );
  } catch {
    return err(safeTurnError('model_outcome_unknown'));
  }
}

/** A credit grant resets the stream generation; an answered approval continues its open message. */
export function approvalReplayStreamMode(
  checkpoint: Pick<TurnCheckpoint, 'generation' | 'waitingForCredit'>,
  generation: number | null
): 'continue' | 'reset' {
  return checkpoint.generation === generation && !checkpoint.waitingForCredit
    ? 'continue'
    : 'reset';
}
