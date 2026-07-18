// Provenance: ported from revsmith artifact-promotion/artifact-draft.ts; org removed and employee renamed to agent.
import { z } from 'zod';

import { nonnegativeSafeIntegerSchema } from '../shared/integer-schemas.js';

const IdSchema = z.string().min(1).max(128);

export const ArtifactDraftSchema = z
  .object({
    agentId: IdSchema,
    conversationId: IdSchema.optional(),
    taskId: IdSchema.optional(),
    title: z.string().min(1).max(256),
    summary: z.string().max(2_000).default(''),
    kind: z.string().max(256),
    mimeType: z.string().min(1).max(256),
    sizeBytes: nonnegativeSafeIntegerSchema,
    status: z.enum(['draft', 'streaming', 'complete', 'failed']).default('draft'),
    sourceTool: z.string().min(1).max(128),
    provenance: z
      .object({
        agentRunId: IdSchema,
        resultRefId: IdSchema,
        toolCallId: IdSchema.optional(),
      })
      .strict(),
  })
  .strict();

export type ArtifactDraft = z.infer<typeof ArtifactDraftSchema>;
