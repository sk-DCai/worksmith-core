import { z } from 'zod';
import {
  CANONICAL_MANAGED_MODEL_ID,
  MANAGED_PROVIDER_ID,
  type RetiredManagedModelId,
  retiredManagedModelIdSchema,
} from '../providers/managed-model-resolution.js';
import { TRANSCRIPT_BODY_VERSION, type TranscriptBody } from './transcript-message.js';

export const TRANSCRIPT_MODEL_REMAP_PART_TYPE = 'model-remap';
export const TRANSCRIPT_MODEL_REMAP_TEXT =
  'This run uses GPT-5.6 Sol because the saved managed model is no longer available.';

export const transcriptModelRemapPartSchema = z
  .object({
    type: z.literal(TRANSCRIPT_MODEL_REMAP_PART_TYPE),
    fromProviderId: z.literal(MANAGED_PROVIDER_ID),
    fromModelId: retiredManagedModelIdSchema,
    toProviderId: z.literal(MANAGED_PROVIDER_ID),
    toModelId: z.literal(CANONICAL_MANAGED_MODEL_ID),
  })
  .strict();
export type TranscriptModelRemapPart = z.infer<typeof transcriptModelRemapPartSchema>;

export const transcriptModelRemapBodySchema = z
  .object({
    v: z.literal(TRANSCRIPT_BODY_VERSION),
    parts: z.tuple([transcriptModelRemapPartSchema]),
    text: z.literal(TRANSCRIPT_MODEL_REMAP_TEXT),
  })
  .strict();
export type TranscriptModelRemapBody = z.infer<typeof transcriptModelRemapBodySchema>;

/** Build the one closed durable body that represents a retired managed selection. */
export function createTranscriptModelRemapBody(
  fromModelId: RetiredManagedModelId
): TranscriptModelRemapBody {
  return transcriptModelRemapBodySchema.parse({
    v: TRANSCRIPT_BODY_VERSION,
    parts: [
      {
        type: TRANSCRIPT_MODEL_REMAP_PART_TYPE,
        fromProviderId: MANAGED_PROVIDER_ID,
        fromModelId,
        toProviderId: MANAGED_PROVIDER_ID,
        toModelId: CANONICAL_MANAGED_MODEL_ID,
      },
    ],
    text: TRANSCRIPT_MODEL_REMAP_TEXT,
  });
}

/** Read only the exact one-part body; malformed or extended variants are not this event. */
export function readTranscriptModelRemap(body: TranscriptBody): TranscriptModelRemapPart | null {
  const parsed = transcriptModelRemapBodySchema.safeParse(body);
  return parsed.success ? parsed.data.parts[0] : null;
}
