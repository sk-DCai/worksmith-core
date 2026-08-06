// Provenance: replaces revsmith projection/projection-writer-port.ts with a runtime-neutral timeline sink.
//
// This port carried EIGHT writers when it was ported. Seven of them
// (`writeTaskOrProject`, `writeArtifactMetadata`, `writeResultRefMetadata`,
// `writeApprovalOrInterrupt`, `writeAuditEvent`, `writeDeliveryOutbox`,
// `writeMemoryMutation`) had no caller anywhere in the runtime, which is why
// every one of them took `input: unknown` — nothing ever passed anything, so
// nothing ever forced a shape. They were an inventory of revsmith's projection
// surface, not of Worksmith's, and their presence made the port read as eight
// durable writes silently doing nothing when in truth it was one. They are gone
// rather than implemented: adapters for callers that do not exist would only
// relocate the emptiness, and each of those concerns already has its own real
// seam here (`artifactPromotion.promote`, `memoryWrite.upsert`, the approval
// store, the effect ledger, the delivery outbox in the channel layer).
import type { Result } from '../shared/result.js';

export interface TimelineProjectionError {
  readonly kind: 'validation' | 'conflict' | 'unavailable';
  readonly message: string;
}

export type IdempotencyKey = string & {
  readonly __idempotencyKey: unique symbol;
};

export function buildIdempotencyKey(input: {
  readonly agentRunId: string;
  readonly seq: number;
  readonly itemKind: string;
}): IdempotencyKey | null {
  const value = `${input.agentRunId}:${input.seq}:${input.itemKind}`;
  return value.length <= 256 ? (value as IdempotencyKey) : null;
}

export interface MessageTimelineInput {
  readonly eventType: 'message.created';
  readonly agentId: string;
  readonly conversationId: string;
  readonly messageId: string;
  /**
   * The run that produced the message, and its position in that run's
   * finalized message list. Both are already what the caller composes the
   * idempotency key from; naming them here means the sink can store the
   * provenance as columns instead of parsing an opaque key — which would be
   * unsafe anyway, since an id may contain the separator.
   */
  readonly agentRunId: string;
  readonly seq: number;
  readonly role: 'assistant';
  readonly kind: 'chat';
}

export interface TimelineProjection {
  /**
   * Record that an assistant message was produced.
   *
   * MUST be idempotent: the turn loop projects at finalization, and a resumed
   * run finalizes again. The key is supplied for auditing the attempt, but it
   * embeds `seq` — a position a resume can renumber — so an implementation that
   * treats the key as the row identity will duplicate on replay. The message is
   * the identity.
   *
   * Failure is the caller's to absorb, never the run's: this returns a typed
   * error rather than throwing.
   */
  writeMessageTimeline(
    input: MessageTimelineInput,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
}
