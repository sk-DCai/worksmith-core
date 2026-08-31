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
        if (attachment.text !== undefined) return [];
        const kind = classifyMime(attachment.mimeType);
        return kind === 'other' ? [] : [kind];
      })
    ),
  ];
}

/** One selection attempt, answering `null` where `selectModel` refuses. */
function trySelectModelId(input: {
  readonly policy: ModelRoutingPolicy;
  readonly taskKind: ModelTaskKind;
  readonly hintedModelId?: string;
  readonly requiredMediaKinds?: readonly MediaKind[];
}): string | null {
  try {
    return selectModel(input).modelId;
  } catch {
    return null;
  }
}

export function resolveTurnModelId(input: {
  readonly routingPolicy: ModelRoutingPolicy;
  readonly hintedModelId?: string;
  readonly attachments: readonly InboundAttachment[];
  readonly taskKind?: ModelTaskKind;
}): string {
  const requiredMediaKinds = requiredMediaKindsFromAttachments(input.attachments);
  const policy = input.routingPolicy;
  const taskKind = input.taskKind ?? 'chat';
  const hintedModelId = input.hintedModelId;
  const hinted = (overrides: { readonly requiredMediaKinds?: readonly MediaKind[] }) =>
    hintedModelId === undefined
      ? null
      : trySelectModelId({ policy, taskKind, hintedModelId, ...overrides });
  return (
    // The pinned model, if it can read what is attached; else any configured
    // model that can — routing away from the user's choice is worth it to give
    // the model the actual bytes.
    hinted({ requiredMediaKinds }) ??
    trySelectModelId({ policy, taskKind, requiredMediaKinds }) ??
    // NOTHING configured can ingest this attachment — a text-only local fleet
    // and a PDF, say. `selectModel` throws for that, and this function used to
    // let the throw escape `prepareAgentTurn` and `runAgentTurn` uncaught, so
    // one unreadable attachment killed the run. Fall back to the model the turn
    // would have used with no attachment at all: `assembleUserContent` then
    // emits the disclosed "A file is attached: …" text part, which is what that
    // already-written degradation exists for and which lets the model say out
    // loud that it cannot see the file.
    hinted({}) ??
    selectModel({ policy, taskKind }).modelId
  );
}
