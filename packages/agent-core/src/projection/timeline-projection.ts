// Provenance: replaces revsmith projection/projection-writer-port.ts with a runtime-neutral timeline sink.
import type { ArtifactDraft } from '../artifact-promotion/artifact-draft.js';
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
  readonly role: 'assistant';
  readonly kind: 'chat';
}

export interface TimelineProjection {
  writeMessageTimeline(
    input: MessageTimelineInput,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
  writeTaskOrProject(
    input: unknown,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
  writeArtifactMetadata(
    input: ArtifactDraft | unknown,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
  writeResultRefMetadata(
    input: unknown,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
  writeApprovalOrInterrupt(
    input: unknown,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
  writeAuditEvent(
    input: unknown,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
  writeDeliveryOutbox(
    input: unknown,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
  writeMemoryMutation(
    input: unknown,
    idempotencyKey: IdempotencyKey
  ): Promise<Result<void, TimelineProjectionError>>;
}
