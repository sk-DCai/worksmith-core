import { z } from 'zod';

/**
 * THE encoder seam: stored attachments → model-call content parts (L1 B2).
 *
 * One function decides what a model receives for an attachment, and it lives in
 * `protocol` rather than beside any one transport because the answer must not
 * depend on which vendor the agent happens to be pointed at. Anthropic and the
 * openai-compatible transports both consume content parts of exactly this shape
 * through their AI-SDK adapters (`image` takes bytes + a media type, `file`
 * takes bytes + a media type + a filename, `text` is text); a provider added
 * later maps from the same union rather than growing a second policy about what
 * an attachment "means".
 *
 * The policy this file owns, in one place:
 *   - a textual attachment goes in as TEXT, named, never as opaque bytes,
 *   - an image goes in natively only when the model declares vision,
 *   - audio goes in as bytes only when the model declares audio,
 *   - anything the model cannot ingest is DISCLOSED as text rather than
 *     dropped — the person can see in the answer that the model was told a file
 *     was attached and did not read it, which is the honest failure (D-55's
 *     "honest absence, never a silent fallback", applied to attachments).
 */

/**
 * What a model declares it can ingest. Structural: no vendor names here.
 *
 * `audio` is a THIRD flag rather than a case of `file` because the turn's model
 * is chosen from the same three kinds (`resolve-turn-model.ts` derives an audio
 * requirement from an audio attachment): dropping it here would route the turn
 * to an audio-capable model and then hand that model a sentence instead of the
 * bytes it was selected for.
 */
export const modelAttachmentCapabilitiesSchema = z
  .object({ image: z.boolean(), file: z.boolean(), audio: z.boolean() })
  .readonly();
export type ModelAttachmentCapabilities = z.infer<typeof modelAttachmentCapabilitiesSchema>;

/**
 * One content part on a chat call. Deliberately the AI-SDK content shape, so
 * the mapping at the dispatch edge is a rename and not a translation.
 */
export type ModelContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly image: Uint8Array; readonly mediaType: string }
  | {
      readonly type: 'file';
      readonly data: Uint8Array;
      readonly mediaType: string;
      readonly filename: string;
    };

/**
 * A stored attachment with its content loaded. `text` is the bounded UTF-8
 * projection a textual attachment gets; `data` is the hash-verified bytes.
 * Exactly one of them is expected — an attachment with neither is a load that
 * failed, and is disclosed rather than silently omitted.
 */
export interface LoadedAttachment {
  readonly artifactId: string;
  readonly name: string;
  readonly mimeType: string | null;
  readonly data?: Uint8Array;
  readonly text?: string;
}

export type AttachmentMimeKind = 'image' | 'file' | 'audio' | 'other';

export function attachmentMimeKind(mimeType: string | null): AttachmentMimeKind {
  const normalized = (mimeType ?? '').trim().toLowerCase();
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.startsWith('application/') || normalized.startsWith('text/')) return 'file';
  return 'other';
}

/**
 * The sentence a model is given about an attachment it cannot ingest. Worded
 * exactly as the turn loop has always worded it: it is prompt text a model has
 * been answering against, so it changes only for a reason.
 */
export function attachmentDisclosureText(attachment: LoadedAttachment): string {
  return `A file is attached: ${attachment.name} (fileId: ${attachment.artifactId}).`;
}

/**
 * One attachment as one content part.
 *
 * Text wins over bytes whenever a text projection exists: a `.md` handed to a
 * vision model as an image is strictly worse than the same file as text, and
 * every transport can read text.
 */
export function encodeAttachmentForModel(
  attachment: LoadedAttachment,
  capabilities: ModelAttachmentCapabilities
): ModelContentPart {
  if (attachment.text !== undefined) {
    return { type: 'text', text: `Attached file ${attachment.name}:\n${attachment.text}` };
  }
  const kind = attachmentMimeKind(attachment.mimeType);
  const mediaType = attachment.mimeType ?? 'application/octet-stream';
  if (attachment.data === undefined || attachment.data.byteLength === 0) {
    return { type: 'text', text: attachmentDisclosureText(attachment) };
  }
  if (kind === 'image' && capabilities.image) {
    return { type: 'image', image: attachment.data, mediaType };
  }
  // Audio and documents both ride the `file` part — what differs is which flag
  // permits them, because a model can read a PDF without hearing a voice note.
  if ((kind === 'file' && capabilities.file) || (kind === 'audio' && capabilities.audio)) {
    return { type: 'file', data: attachment.data, mediaType, filename: attachment.name };
  }
  return { type: 'text', text: attachmentDisclosureText(attachment) };
}

export interface EncodeUserContentInput {
  readonly text: string;
  readonly attachments: readonly LoadedAttachment[];
  readonly capabilities: ModelAttachmentCapabilities;
}

/**
 * The whole user turn as content parts: the typed text first, then one part per
 * attachment IN ORDER. Order is preserved because the person composed it — "the
 * second image" only means anything if the model sees them the way they were
 * attached (verification A5).
 */
export function encodeUserContentForModel(
  input: EncodeUserContentInput
): readonly ModelContentPart[] {
  return [
    ...(input.text.length > 0 ? [{ type: 'text' as const, text: input.text }] : []),
    ...input.attachments.map((attachment) =>
      encodeAttachmentForModel(attachment, input.capabilities)
    ),
  ];
}
