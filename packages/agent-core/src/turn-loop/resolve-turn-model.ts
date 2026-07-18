import { classifyMime } from '../model-routing/model-capabilities.js';
import {
  type MediaKind,
  type ModelRoutingPolicy,
  type ModelTaskKind,
  selectModel,
} from '../model-routing/select-model.js';
import type { InboundAttachment } from './attachment-parts.js';

export function requiredMediaKindsFromAttachments(
  attachments: readonly InboundAttachment[]
): MediaKind[] {
  return [
    ...new Set(
      attachments.flatMap((attachment): MediaKind[] => {
        const kind = classifyMime(attachment.mimeType);
        return kind === 'other' ? [] : [kind];
      })
    ),
  ];
}

export function resolveTurnModelId(input: {
  readonly routingPolicy: ModelRoutingPolicy;
  readonly hintedModelId?: string;
  readonly attachments: readonly InboundAttachment[];
  readonly taskKind?: ModelTaskKind;
}): string {
  const requiredMediaKinds = requiredMediaKindsFromAttachments(input.attachments);
  if (input.hintedModelId) {
    try {
      return selectModel({
        policy: input.routingPolicy,
        taskKind: input.taskKind ?? 'chat',
        hintedModelId: input.hintedModelId,
        requiredMediaKinds,
      }).modelId;
    } catch {
      return selectModel({
        policy: input.routingPolicy,
        taskKind: input.taskKind ?? 'chat',
        requiredMediaKinds,
      }).modelId;
    }
  }
  return selectModel({
    policy: input.routingPolicy,
    taskKind: input.taskKind ?? 'chat',
    requiredMediaKinds,
  }).modelId;
}
