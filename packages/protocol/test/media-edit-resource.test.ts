import { describe, expect, it } from 'vitest';
import {
  parseTranscriptAttachmentVideoUrl,
  transcriptAttachmentVideoUrl,
} from '../src/entities/transcript-attachment-resource.js';

describe('video attachment resource URLs', () => {
  it('round-trips identity without exposing a native path', () => {
    const identity = { messageId: 'msg-video', artifactId: 'artifact-video' };
    const url = transcriptAttachmentVideoUrl(identity);
    expect(url).toBe('worksmith-attachment://video/msg-video/artifact-video');
    expect(parseTranscriptAttachmentVideoUrl(url)).toEqual(identity);
    for (const invalid of [
      `${url}?path=/private/file`,
      `${url}#part`,
      url.replace('//video/', '//audio/'),
      url.replace('//video/', '//user@video/'),
      url.replace('/msg-video/', '/../'),
    ])
      expect(parseTranscriptAttachmentVideoUrl(invalid)).toBeNull();
  });
});
