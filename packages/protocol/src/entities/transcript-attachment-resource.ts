import { runtimeIdSchema } from '../runtime/limits.js';

interface ParsedUrl {
  readonly protocol: string;
  readonly hostname: string;
  readonly username: string;
  readonly password: string;
  readonly port: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  readonly href: string;
}
declare const URL: new (input: string) => ParsedUrl;

/** Renderer-readable identity for one durable media attachment; it never contains a native path. */
export const TRANSCRIPT_ATTACHMENT_SCHEME = 'worksmith-attachment';

export interface TranscriptAttachmentResourceIdentity {
  readonly messageId: string;
  readonly artifactId: string;
}

export function transcriptAttachmentImageUrl(input: TranscriptAttachmentResourceIdentity): string {
  return attachmentUrl('image', input);
}

export function transcriptAttachmentAudioUrl(input: TranscriptAttachmentResourceIdentity): string {
  return attachmentUrl('audio', input);
}

function attachmentUrl(
  kind: 'image' | 'audio' | 'video',
  input: TranscriptAttachmentResourceIdentity
): string {
  const messageId = runtimeIdSchema.parse(input.messageId);
  const artifactId = runtimeIdSchema.parse(input.artifactId);
  return `${TRANSCRIPT_ATTACHMENT_SCHEME}://${kind}/${encodeURIComponent(messageId)}/${encodeURIComponent(artifactId)}`;
}

/**
 * Parses only the canonical URL emitted above. Query, fragment, credentials,
 * ports and alternate authorities are intentionally outside this resource API.
 */
export function parseTranscriptAttachmentImageUrl(
  input: string
): TranscriptAttachmentResourceIdentity | null {
  return parseAttachmentUrl(input, 'image');
}

export function parseTranscriptAttachmentAudioUrl(
  input: string
): TranscriptAttachmentResourceIdentity | null {
  return parseAttachmentUrl(input, 'audio');
}

function parseAttachmentUrl(
  input: string,
  kind: 'image' | 'audio' | 'video'
): TranscriptAttachmentResourceIdentity | null {
  try {
    const url = new URL(input);
    if (
      url.protocol !== `${TRANSCRIPT_ATTACHMENT_SCHEME}:` ||
      url.hostname !== kind ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return null;
    }
    const segments = url.pathname.split('/');
    if (segments.length !== 3 || segments[0] !== '') return null;
    const messageId = runtimeIdSchema.parse(decodeURIComponent(segments[1] ?? ''));
    const artifactId = runtimeIdSchema.parse(decodeURIComponent(segments[2] ?? ''));
    const parsed = { messageId, artifactId };
    return url.href === attachmentUrl(kind, parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function transcriptAttachmentVideoUrl(input: TranscriptAttachmentResourceIdentity): string {
  return attachmentUrl('video', input);
}
export function parseTranscriptAttachmentVideoUrl(
  input: string
): TranscriptAttachmentResourceIdentity | null {
  return parseAttachmentUrl(input, 'video');
}
