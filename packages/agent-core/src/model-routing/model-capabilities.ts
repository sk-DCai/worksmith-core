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

export function attachmentSupportedNatively(
  mime: string,
  capabilities: ModelCapabilities
): boolean {
  const kind = classifyMime(mime);
  return kind === 'image'
    ? capabilities.image
    : kind === 'audio'
      ? capabilities.audio
      : kind === 'file'
        ? capabilities.file
        : false;
}
