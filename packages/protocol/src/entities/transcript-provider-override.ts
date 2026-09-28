import { z } from 'zod';
import { FIRST_USE_PERSONAL_BEDROCK_MODEL_ID } from './agent-creation-intent.js';
import { TRANSCRIPT_BODY_VERSION, type TranscriptBody } from './transcript-message.js';

/**
 * The one quiet line a run gets when admission moved it off the managed default
 * and onto the person's own AWS Bedrock key (D-2 / B14c, 2026-09-17): a routine,
 * a channel reply or an agent-to-agent start of the built-in Assistant on a
 * profile with no managed sign-in and exactly one Bedrock source connected.
 *
 * Same shape and same discipline as `transcript-model-remap.ts`: a closed
 * one-part `system_event` body with a fixed sentence, written once per admitted
 * run, so the transcript, the receipt and the admission record name the same
 * source. `sourceRevision` is the hash the utility pinned the source at — the
 * same digest B14d's personal-setup authority uses — so a later reader can tell
 * WHICH connection the run used, not merely which provider.
 */
export const TRANSCRIPT_PROVIDER_OVERRIDE_PART_TYPE = 'provider-override';
// Rows written by older builds keep the model and sentence they recorded.
const SOL_MODEL_ID = 'us.openai.gpt-6-sol';
const LEGACY_MODEL_ID = 'us.openai.gpt-5.6-sol';
const LEGACY_OVERRIDE_TEXT =
  'This run uses GPT-5.6 Sol on your AWS Bedrock key because you are not signed in to Worksmith.';
const SOL_OVERRIDE_TEXT =
  'This run uses GPT-6 Sol on your AWS Bedrock key because you are not signed in to Worksmith.';
export const TRANSCRIPT_PROVIDER_OVERRIDE_TEXT =
  'This run uses Claude Opus 5.5 on your AWS Bedrock key because you are not signed in to Worksmith.';
export const PROVIDER_OVERRIDE_REASON = 'own_key_unattended';

export const transcriptProviderOverridePartSchema = z
  .object({
    type: z.literal(TRANSCRIPT_PROVIDER_OVERRIDE_PART_TYPE),
    reason: z.literal(PROVIDER_OVERRIDE_REASON),
    fromProviderId: z.literal('worksmith-managed'),
    fromModelId: z.string().min(1),
    toProviderId: z.literal('bedrock'),
    toModelId: z.enum([FIRST_USE_PERSONAL_BEDROCK_MODEL_ID, SOL_MODEL_ID, LEGACY_MODEL_ID]),
    sourceId: z.string().min(1),
    sourceRevision: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export type TranscriptProviderOverridePart = z.infer<typeof transcriptProviderOverridePartSchema>;

export const transcriptProviderOverrideBodySchema = z
  .object({
    v: z.literal(TRANSCRIPT_BODY_VERSION),
    parts: z.tuple([transcriptProviderOverridePartSchema]),
    text: z.enum([TRANSCRIPT_PROVIDER_OVERRIDE_TEXT, SOL_OVERRIDE_TEXT, LEGACY_OVERRIDE_TEXT]),
  })
  .strict()
  .refine((body) => body.text === overrideText(body.parts[0].toModelId), {
    message: 'Override text must name the recorded model',
  });

function overrideText(modelId: TranscriptProviderOverridePart['toModelId']): string {
  if (modelId === LEGACY_MODEL_ID) return LEGACY_OVERRIDE_TEXT;
  return modelId === SOL_MODEL_ID ? SOL_OVERRIDE_TEXT : TRANSCRIPT_PROVIDER_OVERRIDE_TEXT;
}
export type TranscriptProviderOverrideBody = z.infer<typeof transcriptProviderOverrideBodySchema>;

/** Build the closed durable body for one admitted own-key override. */
export function createTranscriptProviderOverrideBody(
  part: Omit<TranscriptProviderOverridePart, 'type'>
): TranscriptProviderOverrideBody {
  return transcriptProviderOverrideBodySchema.parse({
    v: TRANSCRIPT_BODY_VERSION,
    parts: [{ type: TRANSCRIPT_PROVIDER_OVERRIDE_PART_TYPE, ...part }],
    text: overrideText(part.toModelId),
  });
}

/** Read only the exact one-part body; anything else is not this event. */
export function readTranscriptProviderOverride(
  body: TranscriptBody
): TranscriptProviderOverridePart | null {
  const parsed = transcriptProviderOverrideBodySchema.safeParse(body);
  return parsed.success ? parsed.data.parts[0] : null;
}
