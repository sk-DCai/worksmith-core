import type { FilePart, ImagePart, TextPart } from 'ai';

import {
  attachmentSupportedNatively,
  classifyMime,
  type ModelCapabilities,
} from '../model-routing/model-capabilities.js';

export interface InboundAttachment {
  readonly fileId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly hash: string;
  readonly signedUrl: string;
  /** Trusted app-owned bytes loaded by the desktop utility. */
  readonly data?: Uint8Array;
  /** Bounded UTF-8 text projection for textual attachments. */
  readonly text?: string;
  readonly inboxPath?: string;
}

export interface AssembleUserContentInput {
  readonly text: string;
  readonly attachments: readonly InboundAttachment[];
  readonly capabilities: ModelCapabilities;
  readonly messageId: string;
}

export type AssembledPart = TextPart | ImagePart | FilePart;

/**
 * The attachment as provider-native content, or `null` when its URL is not one.
 *
 * `signedUrl` is a revsmith-era shape: it presumes a cloud file host handing
 * out absolute signed URLs. Worksmith is a local desktop app with no such host,
 * so the first producer to fill this field will plausibly hand over an absolute
 * path or a bare filename — and `new URL(...)` throws a TypeError on both.
 * Nothing between here and `runAgentTurn`'s caller catches it, so one malformed
 * attachment used to take down the whole run.
 *
 * Answering `null` routes the attachment through the same disclosed text part
 * an un-ingestible attachment already gets: the model is told a file was
 * attached and does not receive bytes it cannot fetch, which is both true and
 * visible to the user in the answer.
 */
function nativePart(attachment: InboundAttachment): ImagePart | FilePart | null {
  if (attachment.data !== undefined) {
    if (classifyMime(attachment.mimeType) === 'image') {
      return {
        type: 'image',
        image: attachment.data,
        mediaType: attachment.mimeType,
      };
    }
    return {
      type: 'file',
      data: attachment.data,
      mediaType: attachment.mimeType,
      filename: attachment.filename,
    };
  }
  let url: URL;
  try {
    url = new URL(attachment.signedUrl);
  } catch {
    return null;
  }
  if (classifyMime(attachment.mimeType) === 'image') {
    return {
      type: 'image',
      image: url,
      mediaType: attachment.mimeType,
    };
  }
  return {
    type: 'file',
    data: url,
    mediaType: attachment.mimeType,
    filename: attachment.filename,
  };
}

export async function assembleUserContent(
  input: AssembleUserContentInput
): Promise<AssembledPart[]> {
  return [
    ...(input.text ? [{ type: 'text' as const, text: input.text }] : []),
    ...input.attachments.map((attachment): AssembledPart => {
      if (attachment.text !== undefined) {
        return {
          type: 'text',
          text: `Attached file ${attachment.filename}:\n${attachment.text}`,
        };
      }
      const native = attachmentSupportedNatively(attachment.mimeType, input.capabilities)
        ? nativePart(attachment)
        : null;
      return (
        native ?? {
          type: 'text',
          text: `A file is attached: ${attachment.filename} (fileId: ${attachment.fileId}).`,
        }
      );
    }),
  ];
}
