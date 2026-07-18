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
  readonly inboxPath?: string;
}

export interface AssembleUserContentInput {
  readonly text: string;
  readonly attachments: readonly InboundAttachment[];
  readonly capabilities: ModelCapabilities;
  readonly messageId: string;
}

export type AssembledPart = TextPart | ImagePart | FilePart;

function nativePart(attachment: InboundAttachment): ImagePart | FilePart {
  const url = new URL(attachment.signedUrl);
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
    ...input.attachments.map(
      (attachment): AssembledPart =>
        attachmentSupportedNatively(attachment.mimeType, input.capabilities)
          ? nativePart(attachment)
          : {
              type: 'text',
              text: `A file is attached: ${attachment.filename} (fileId: ${attachment.fileId}).`,
            }
    ),
  ];
}
