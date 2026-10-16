import { describe, expect, it } from 'vitest';
import {
  musicAvailabilitySchema,
  musicGenerationInputSchema,
  parseTranscriptAttachmentAudioUrl,
  parseTranscriptAttachmentImageUrl,
  transcriptAttachmentAudioUrl,
} from '../src/index.js';

describe('music inputs and attachment identities', () => {
  it('requires explicit lyrics or instrumental mode and enforces the documented bounds', () => {
    expect(musicGenerationInputSchema.safeParse({ prompt: 'Folk' }).success).toBe(false);
    expect(
      musicGenerationInputSchema.safeParse({ prompt: 'Folk', instrumental: true }).success
    ).toBe(true);
    expect(
      musicGenerationInputSchema.safeParse({ prompt: 'Folk', lyrics: 'Morning light' }).success
    ).toBe(true);
    expect(
      musicGenerationInputSchema.safeParse({
        prompt: 'Folk',
        instrumental: true,
        lyrics: 'Morning light',
      }).success
    ).toBe(false);
    expect(
      musicGenerationInputSchema.safeParse({ prompt: 'Folk', lyrics: 'x'.repeat(3501) }).success
    ).toBe(false);
    expect(
      musicGenerationInputSchema.safeParse({ prompt: 'x'.repeat(2001), instrumental: true }).success
    ).toBe(false);
  });
  it('accepts Gateway absence and preserves older availability reads', () => {
    for (const reason of [
      'no_gateway_models',
      'managed_media_unavailable',
      'minimax_not_connected',
    ])
      expect(
        musicAvailabilitySchema.safeParse({
          available: false,
          reason,
          detail: 'Connect MiniMax to make music.',
        }).success
      ).toBe(true);
  });
  it('uses a canonical audio URL that carries no native filesystem path', () => {
    const identity = { messageId: 'message-music', artifactId: 'attachment-music' };
    const url = transcriptAttachmentAudioUrl(identity);
    expect(parseTranscriptAttachmentAudioUrl(url)).toEqual(identity);
    expect(parseTranscriptAttachmentImageUrl(url)).toBeNull();
    for (const invalid of [
      url + '?path=/etc',
      url + '#fragment',
      url.replace('://audio/', '://image/'),
      url.replace('://audio/', '://name@audio/'),
    ]) {
      expect(parseTranscriptAttachmentAudioUrl(invalid)).toBeNull();
    }
  });
});
