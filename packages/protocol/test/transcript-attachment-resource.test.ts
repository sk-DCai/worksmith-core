import { describe, expect, it } from 'vitest';
import { parseTranscriptAttachmentImageUrl, transcriptAttachmentImageUrl } from '../src/index.js';

describe('durable transcript attachment resource URLs', () => {
  it('round-trips only message and artifact identities', () => {
    const url = transcriptAttachmentImageUrl({
      messageId: 'msg-one',
      artifactId: 'attachment-two',
    });
    expect(url).toBe('worksmith-attachment://image/msg-one/attachment-two');
    expect(parseTranscriptAttachmentImageUrl(url)).toEqual({
      messageId: 'msg-one',
      artifactId: 'attachment-two',
    });
  });

  it.each([
    'https://image/msg-one/attachment-two',
    'worksmith-attachment://other/msg-one/attachment-two',
    'worksmith-attachment://user@image/msg-one/attachment-two',
    'worksmith-attachment://image:80/msg-one/attachment-two',
    'worksmith-attachment://image/msg-one/attachment-two?path=/tmp/private',
    'worksmith-attachment://image/msg-one/attachment-two#fragment',
    'worksmith-attachment://image/msg-one/attachment-two/extra',
    'worksmith-attachment://image/msg-one/%2e%2e',
    'worksmith-attachment://IMAGE/msg-one/attachment-two',
  ])('refuses non-canonical or widened input %s', (url) => {
    expect(parseTranscriptAttachmentImageUrl(url)).toBeNull();
  });
});
