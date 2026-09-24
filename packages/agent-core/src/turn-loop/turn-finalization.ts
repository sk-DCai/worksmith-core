import { transcriptInteractivePartsFromUiParts } from '@worksmith/protocol';
import type { UIMessage } from 'ai';

import type { ArtifactDraft } from '../artifact-promotion/artifact-draft.js';
import type { ArtifactPromotionDecision } from '../artifact-promotion/artifact-promotion-policy.js';
import type { MemoryItemDraft } from '../memory/memory-store-port.js';
import { teachDraftFacets } from '../memory/teach-shape.js';
import { extractPersistableTeachCandidates, type TeachCandidate } from '../memory/teach-signal.js';
import { buildIdempotencyKey } from '../projection/timeline-projection.js';
import { ok, type Result } from '../shared/result.js';
import { extractArtifactCandidates } from './artifact-candidates.js';
import type { CapabilityEpoch } from './capability-epoch.js';
import { splitAssistantUiMessages } from './message-break-messages.js';
import { personAuthoredPrompt } from './person-authored-input.js';
import { safeLogContext } from './safe-errors.js';
import { uiMessageId, uiMessagesText, uiMessageText } from './turn-helpers.js';
import type {
  ModelAttemptBilling,
  RunAgentTurnError,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  RunAgentTurnResult,
  SuspensionInfo,
  TurnExecutionResult,
} from './types.js';

export async function settleModelAttemptUsage(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly runId: string;
  readonly modelId: string;
  readonly stepIndex: number;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly billing: ModelAttemptBilling;
}): Promise<void> {
  const usage =
    input.billing.status === 'reported' || input.billing.status === 'estimated'
      ? input.billing.usage
      : undefined;
  try {
    await input.ports.costMeter.recordModelUsage({
      agentId: input.turn.agentId,
      runId: input.runId,
      modelId: input.modelId,
      attemptId: input.attemptId,
      stepIndex: input.stepIndex,
      attemptNumber: input.attemptNumber,
      billingStatus: input.billing.status,
      unknownAfterInterrupt: input.billing.status === 'unknown_after_interrupt',
      // Every real provider attempt has a distinct event. Replaying settlement
      // for one attempt still dedupes, while retries are retained.
      usageEventId: `${input.attemptId}:model_usage`,
      ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    });
  } catch {
    input.ports.logger.warn('costMeter.recordModelUsage failed', {
      runId: input.runId,
      ...safeLogContext('cost_meter_failed'),
    });
  }
}

export async function finalizeAgentTurn(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly runId: string;
  readonly modelId: string;
  readonly stream: TurnExecutionResult;
  readonly suspension?: SuspensionInfo;
  /** C-38's stamp for this turn, carried from the checkpoint. */
  readonly capabilityEpoch?: CapabilityEpoch;
}): Promise<Result<RunAgentTurnResult, RunAgentTurnError>> {
  // F2: the projection seams see the turn's messages the way the live stream
  // delivered them — split at `<next-message>` lines, with the ids the stream
  // already stamped. The checkpoint the caller holds keeps the raw messages.
  const finalization: FinalizationInput = {
    ...input,
    stream: { ...input.stream, uiMessages: splitAssistantUiMessages(input.stream.uiMessages) },
  };
  await promoteArtifacts(finalization);
  await promoteRunOutputs(finalization);
  const projectedIds = await projectAssistantMessages(finalization);
  await writeMemories(finalization);

  const suspension = input.suspension ?? (await input.ports.suspension?.getSuspension());
  if (suspension) {
    return ok({
      cancelled: false,
      suspended: true,
      suspension,
      projectedAssistantMessageIds: projectedIds,
      stepCount: input.stream.steps.length,
    });
  }
  return ok({
    cancelled: false,
    projectedAssistantMessageIds: projectedIds,
    stepCount: input.stream.steps.length,
  });
}

async function promoteArtifacts(input: FinalizationInput): Promise<void> {
  let sequence = 0;
  for (const message of assistantMessages(input.stream.uiMessages)) {
    const text = uiMessageText(message);
    if (!text.includes('<artifact')) continue;
    for (const candidate of extractArtifactCandidates(text)) {
      sequence += 1;
      const resultRefId = `${input.runId}:artifact:${sequence}`;
      let decision: ArtifactPromotionDecision;
      try {
        decision = input.ports.artifactPromotion.policy.evaluate({
          resultRefId,
          mimeType: candidate.mimeType,
          sizeBytes: candidate.sizeBytes,
          sourceToolName: 'assistant_artifact_block',
          isUserFacing: true,
          explicitPromote: true,
          agentId: input.turn.agentId,
          agentRunId: input.runId,
          conversationId: input.turn.conversationId,
          ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
        });
      } catch {
        input.ports.logger.warn('artifact promotion policy failed', {
          runId: input.runId,
          ...safeLogContext('artifact_policy_failed'),
        });
        continue;
      }
      if (decision.kind !== 'promote') continue;
      const draft: ArtifactDraft = decision.draft ?? {
        agentId: input.turn.agentId,
        conversationId: input.turn.conversationId,
        ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
        title: candidate.title,
        summary: '',
        kind: candidate.kind,
        mimeType: candidate.mimeType,
        sizeBytes: candidate.sizeBytes,
        status: 'draft',
        sourceTool: 'assistant_artifact_block',
        provenance: { agentRunId: input.runId, resultRefId },
      };
      try {
        const result = await input.ports.artifactPromotion.promote({
          draft,
          agentId: input.turn.agentId,
          conversationId: input.turn.conversationId,
          agentRunId: input.runId,
        });
        if (!result.ok) {
          input.ports.logger.warn('artifactPromotion.promote returned err', {
            runId: input.runId,
            ...safeLogContext('artifact_promotion_rejected'),
          });
        }
      } catch {
        input.ports.logger.warn('artifactPromotion.promote failed', {
          runId: input.runId,
          ...safeLogContext('artifact_promotion_failed'),
        });
      }
    }
  }
}

/**
 * Promotes what the run actually produced.
 *
 * `promoteArtifacts` above is gated on `<artifact …>` blocks in assistant text
 * — a shape no Worksmith prompt asks a model to emit, and whose body is thrown
 * away before the draft is built. That gate never opens, which is why the
 * `artifacts` table was empty by construction in every store observed even
 * before the policy was a bootstrap-smoke stub. This pass starts from the run's
 * own durable record of the files it wrote instead.
 *
 * It runs BEFORE the suspension check, alongside the other finalization writes,
 * so an approval-suspended turn promotes what it produced up to the gate; the
 * port is required to be idempotent, so the resumed turn re-promoting the same
 * bytes must not mint a second version.
 */
async function promoteRunOutputs(input: FinalizationInput): Promise<void> {
  try {
    const result = await input.ports.artifactPromotion.promoteRunOutputs({
      agentId: input.turn.agentId,
      conversationId: input.turn.conversationId,
      agentRunId: input.runId,
      // THE WHOLE TURN, not its closing message (D-63). The prose-named policy
      // decides what to promote by reading what the run said about the files it
      // wrote — and since a turn is several messages, a deliverable named in the
      // first one ("I've written the report to grants/summary.md") is followed
      // by two tool steps and a closing "done". Reading only the last message
      // silently stopped promoting exactly the runs that explain themselves.
      userFacingText: uiMessagesText(assistantMessages(input.stream.uiMessages)),
      ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
    });
    if (!result.ok) {
      input.ports.logger.warn('artifactPromotion.promoteRunOutputs returned err', {
        runId: input.runId,
        ...safeLogContext('artifact_run_outputs_rejected'),
      });
    }
  } catch {
    input.ports.logger.warn('artifactPromotion.promoteRunOutputs failed', {
      runId: input.runId,
      ...safeLogContext('artifact_run_outputs_failed'),
    });
  }
}

/**
 * F-61: this pass wrote nothing in production for as long as the table existed.
 * Every assistant `uiMessage` arrived with an empty id (see
 * `assistantMessageIdFor`), and the skip that swallowed them reported
 * itself through `ports.logger` — a port production composes as a no-op. The
 * feature and its only diagnostic were disabled by the same defect.
 *
 * There is deliberately no local id guard now. An unidentifiable message is a
 * row the projection could only assert falsely, and the PORT already refuses it
 * — with a typed `validation` error and, in the desktop composition, an
 * allowlisted `WORKSMITH_UTILITY_DEGRADED` line. Refusing it here as well would
 * only restore the silent path.
 */
async function projectAssistantMessages(input: FinalizationInput): Promise<string[]> {
  const projected: string[] = [];
  let sequence = 0;
  for (const message of assistantMessages(input.stream.uiMessages)) {
    const messageId = uiMessageId(message);
    sequence += 1;
    // Ahead of the timeline's own guard below: the transcript is a separate
    // durable record and must not be skipped by a key the OTHER sink could not
    // compose.
    await projectTranscriptMessage(input, {
      messageId,
      seq: sequence,
      text: uiMessageText(message),
      parts: transcriptInteractivePartsFromUiParts(message.parts),
      // C-38: the capability surface this turn ran under. Taken from the
      // CHECKPOINT rather than recomputed so seam 2 (settlement) stamps the
      // identical value — both writers target one append key and the first to
      // land wins the body, so a stamp either of them could compute
      // independently would depend on which one raced ahead.
      ...(input.capabilityEpoch ? { provenance: input.capabilityEpoch } : {}),
    });
    const key = buildIdempotencyKey({
      agentRunId: input.runId,
      seq: sequence,
      itemKind: 'message_timeline',
    });
    if (!key) continue;
    try {
      const result = await input.ports.timelineProjection.writeMessageTimeline(
        {
          eventType: 'message.created',
          agentId: input.turn.agentId,
          conversationId: input.turn.conversationId,
          messageId,
          agentRunId: input.runId,
          seq: sequence,
          role: 'assistant',
          kind: 'chat',
        },
        key
      );
      if (result.ok) projected.push(messageId);
      else {
        input.ports.logger.warn('timelineProjection.writeMessageTimeline returned err', {
          runId: input.runId,
          messageId,
          error: result.error.kind,
        });
      }
    } catch {
      input.ports.logger.warn('timeline projection failed', {
        runId: input.runId,
        messageId,
        ...safeLogContext('timeline_projection_failed'),
      });
    }
  }
  return projected;
}

/**
 * Seam 3 of the W1a dual write (transcript RFC C-33): the same assistant message
 * as the timeline row above, but with its WORDS, in the conversation that
 * outlives the task.
 *
 * WHY IT IS BESIDE THE TIMELINE WRITE RATHER THAN INSIDE IT. This is the only
 * seam that fires for a run with no mounted view — automation, channel ingress,
 * A2A — which is exactly the history the transcript exists to stop losing
 * (`message-timeline.ts:16-26`). It is a second port rather than a widened
 * `MessageTimelineInput` because `message_timeline` is deliberately ids-only and
 * W1c deletes it; folding content into it would grow the table W1 is retiring.
 *
 * WHY IT DOES NOT DECIDE ANYTHING. No id guard, no conversation derivation, no
 * clock: an unidentifiable or unwritable message is the ADAPTER's to refuse,
 * with a typed error and an allowlisted degraded line — the lesson of F-61, where
 * the caller's own skip reported itself through a `logger` production composes as
 * a no-op, disabling the feature and its only diagnostic together.
 *
 * NEVER THROWS. A transcript is a secondary record of a turn that has already
 * happened; failing the turn to record it would be the wrong trade twice over.
 */
async function projectTranscriptMessage(
  input: FinalizationInput,
  message: {
    readonly messageId: string;
    readonly seq: number;
    readonly text: string;
    readonly parts: ReturnType<typeof transcriptInteractivePartsFromUiParts>;
    readonly provenance?: { readonly epoch: string; readonly epochAlgo: number };
  }
): Promise<void> {
  const port = input.ports.transcriptProjection;
  if (port === undefined) return;
  try {
    const result = await port.writeAssistantMessage({
      agentId: input.turn.agentId,
      ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
      agentRunId: input.runId,
      messageId: message.messageId,
      seq: message.seq,
      text: message.text,
      parts: message.parts,
      ...(message.provenance ? { provenance: message.provenance } : {}),
    });
    if (!result.ok) {
      input.ports.logger.warn('transcriptProjection.writeAssistantMessage returned err', {
        runId: input.runId,
        messageId: message.messageId,
        error: result.error.kind,
      });
    }
  } catch {
    input.ports.logger.warn('transcript projection failed', {
      runId: input.runId,
      messageId: message.messageId,
      ...safeLogContext('transcript_projection_failed'),
    });
  }
}

async function writeMemories(input: FinalizationInput): Promise<void> {
  // Conservative inline capture: only explicit teach signals (the shared
  // `Remember:` grammar + correction phrasings) become drafts. Drafts route
  // through `memoryWrite.upsert`, which is the write-authority seam — the
  // authority classifies each draft as create/reinforce/supersede/coexist
  // against active same-namespace items (no direct-to-store bypass).
  // `extractPersistableTeachCandidates` is the SAME capped predicate the
  // prompt builder uses for the explicit-teach disclosure, so the model is only
  // ever told about writes this path will actually attempt. Only the person's
  // own input can teach (S-1): a peer's `Remember:` line never becomes one.
  const candidates = extractPersistableTeachCandidates(
    personAuthoredPrompt(input.turn, input.ports) ?? ''
  );
  for (const candidate of candidates) {
    const draft = teachCandidateDraft(candidate, input);
    try {
      const result = await input.ports.memoryWrite.upsert({ draft });
      if (!result.ok) {
        input.ports.logger.warn('memoryWrite.upsert returned err', {
          runId: input.runId,
          ...safeLogContext('memory_write_rejected'),
        });
      } else if (result.value.redaction.applied) {
        // The stored row now differs from what the user asked to store. The
        // model was told to expect this at prompt-build time (the disclosure
        // runs the same masker); this records that it actually happened.
        // Pattern names only — logging the mask must not undo it.
        input.ports.logger.info('memory write masked a credential-shaped value', {
          runId: input.runId,
          patterns: [...result.value.redaction.patterns],
        });
      }
    } catch {
      input.ports.logger.warn('memoryWrite.upsert failed', {
        runId: input.runId,
        ...safeLogContext('memory_write_failed'),
      });
    }
  }
}

function teachCandidateDraft(candidate: TeachCandidate, input: FinalizationInput): MemoryItemDraft {
  return {
    scope: { kind: 'agent', agentId: input.turn.agentId },
    // A stated preference is filed as one (type + category + modality); anything
    // else keeps the conservative inline-capture defaults.
    ...teachDraftFacets(candidate.content, { type: 'context', modality: 'fact' }),
    content: candidate.content,
    source: `agent-turn:${input.runId}`,
    confidence: 0.5,
    isActive: true,
    entity: null,
    sourceConversationId: input.turn.conversationId,
    pinnedByUser: false,
    pinnedAt: null,
    writtenBy: 'user',
  };
}

function assistantMessages(messages: readonly UIMessage[]): UIMessage[] {
  return messages.filter((message) => message.role === 'assistant');
}

type FinalizationInput = Parameters<typeof finalizeAgentTurn>[0];
