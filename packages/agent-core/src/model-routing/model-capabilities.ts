import { z } from 'zod';

export const ModelCapabilitiesSchema = z
  .object({
    image: z.boolean(),
    file: z.boolean(),
    audio: z.boolean(),
  })
  .strict();
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;

export type MimeKind = 'image' | 'file' | 'audio' | 'other';

/**
 * Which of the three ingestible kinds a MIME type is. Model SELECTION reads
 * this (`resolve-turn-model.ts`); what a model is actually handed for an
 * attachment is decided once, in `@worksmith/protocol`'s
 * `encodeAttachmentForModel` — there is deliberately no second capability check
 * here for a caller to reach for and drift from the encoder.
 */
export function classifyMime(mime: string): MimeKind {
  const normalized = mime.trim().toLowerCase();
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  if (
    normalized === 'application/pdf' ||
    normalized.startsWith('application/') ||
    normalized.startsWith('text/')
  ) {
    return 'file';
  }
  return 'other';
}
