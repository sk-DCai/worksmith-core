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

/** Renderer-readable identity for one durable image; it never contains a native path. */
export const TRANSCRIPT_ATTACHMENT_SCHEME = 'worksmith-attachment';

export interface TranscriptAttachmentResourceIdentity {
  readonly messageId: string;
  readonly artifactId: string;
}

export function transcriptAttachmentImageUrl(input: TranscriptAttachmentResourceIdentity): string {
  const messageId = runtimeIdSchema.parse(input.messageId);
  const artifactId = runtimeIdSchema.parse(input.artifactId);
  return `${TRANSCRIPT_ATTACHMENT_SCHEME}://image/${encodeURIComponent(messageId)}/${encodeURIComponent(artifactId)}`;
}

/**
 * Parses only the canonical URL emitted above. Query, fragment, credentials,
 * ports and alternate authorities are intentionally outside this resource API.
 */
export function parseTranscriptAttachmentImageUrl(
  input: string
): TranscriptAttachmentResourceIdentity | null {
  try {
    const url = new URL(input);
    if (
      url.protocol !== `${TRANSCRIPT_ATTACHMENT_SCHEME}:` ||
      url.hostname !== 'image' ||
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
    return url.href === transcriptAttachmentImageUrl(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
