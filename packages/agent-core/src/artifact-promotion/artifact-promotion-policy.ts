// Provenance: ported from revsmith artifact-promotion/artifact-promotion-policy.ts; org removed and employee renamed to agent.
import { z } from 'zod';

import type { ArtifactDraft } from './artifact-draft.js';

export const ArtifactPromotionEvaluationInputSchema = z
  .object({
    resultRefId: z.string().min(1).max(128),
    /** The file this candidate is, when it is one. See `ArtifactDraftSchema.path`. */
    path: z.string().min(1).max(4_096).optional(),
    mimeType: z.string().trim().min(1).max(256),
    sizeBytes: z
      .number()
      .int()
      .nonnegative()
      .max(32 * 1_024 * 1_024 * 1_024),
    sourceToolName: z.string().trim().min(1).max(128),
    isUserFacing: z.boolean(),
    explicitPromote: z.boolean(),
    agentId: z.string().min(1).max(128),
    agentRunId: z.string().min(1).max(128),
    conversationId: z.string().min(1).max(128).optional(),
    taskId: z.string().min(1).max(128).optional(),
    toolCallId: z.string().min(1).max(128).optional(),
  })
  .strict();

export type ArtifactPromotionEvaluationInput = z.infer<
  typeof ArtifactPromotionEvaluationInputSchema
>;

export type ArtifactPromotionDecision =
  | { readonly kind: 'promote'; readonly draft?: ArtifactDraft }
  | { readonly kind: 'skip'; readonly reason: string };

export interface ArtifactPromotionPolicy {
  evaluate(input: ArtifactPromotionEvaluationInput): ArtifactPromotionDecision;
}
