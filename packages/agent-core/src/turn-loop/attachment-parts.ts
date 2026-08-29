import {
  encodeUserContentForModel,
  type LoadedAttachment,
  type ModelContentPart,
} from '@worksmith/protocol';
import type { FilePart, ImagePart, TextPart } from 'ai';

import type { ModelCapabilities } from '../model-routing/model-capabilities.js';

export interface InboundAttachment {
  readonly fileId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly hash: string;
  /** Trusted app-owned bytes loaded by the desktop utility. */
  readonly data?: Uint8Array;
  /** Bounded UTF-8 text projection for textual attachments. */
  readonly text?: string;
  readonly inboxPath?: string;
  /**
   * Revsmith-era: a cloud file host handing out absolute signed URLs. Worksmith
   * is a local desktop app with no such host, and nothing reads this — an
   * attachment reaches a model as owned bytes or as a disclosed text part.
   */
  readonly signedUrl?: string;
}

export interface AssembleUserContentInput {
  readonly text: string;
  readonly attachments: readonly InboundAttachment[];
  readonly capabilities: ModelCapabilities;
  readonly messageId: string;
}

export type AssembledPart = TextPart | ImagePart | FilePart;

/**
 * The AI-SDK part for one encoded part. A rename, not a translation: the
 * protocol union is deliberately the AI-SDK content shape, so the anthropic and
 * openai-compatible transports both receive what their adapters expect without
 * this file knowing either of them exists.
 */
function toAssembledPart(part: ModelContentPart): AssembledPart {
  if (part.type === 'text') return { type: 'text', text: part.text };
  if (part.type === 'image') {
    return { type: 'image', image: part.image, mediaType: part.mediaType };
  }
  return {
    type: 'file',
    data: part.data,
    mediaType: part.mediaType,
    filename: part.filename,
  };
}

/**
 * The user turn as model content.
 *
 * WHAT an attachment becomes is decided ONCE, in
 * `@worksmith/protocol`'s `encodeUserContentForModel`, so that a second
 * transport cannot arrive at a different answer about whether a `.md` goes in
 * as text or whether a text-only model is told an image was attached. This
 * function's whole remaining job is the AI-SDK type shape.
 */
export async function assembleUserContent(
  input: AssembleUserContentInput
): Promise<AssembledPart[]> {
  const loaded = input.attachments.map(
    (attachment): LoadedAttachment => ({
      artifactId: attachment.fileId,
      name: attachment.filename,
      mimeType: attachment.mimeType,
      ...(attachment.data === undefined ? {} : { data: attachment.data }),
      ...(attachment.text === undefined ? {} : { text: attachment.text }),
    })
  );
  return encodeUserContentForModel({
    text: input.text,
    attachments: loaded,
    capabilities: {
      image: input.capabilities.image,
      file: input.capabilities.file,
      audio: input.capabilities.audio,
    },
  }).map(toAssembledPart);
}
