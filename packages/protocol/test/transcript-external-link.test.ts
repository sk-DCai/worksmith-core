import { describe, expect, it } from 'vitest';
import {
  canonicalTranscriptExternalUrl,
  TRANSCRIPT_EXTERNAL_LINK_CHANNEL,
  TRANSCRIPT_EXTERNAL_URL_MAX_LENGTH,
  transcriptExternalUrlSchema,
} from '../src/index.js';

describe('transcript external-link contract', () => {
  it.each([
    ['https://example.com/docs', 'https://example.com/docs'],
    ['http://example.com', 'http://example.com/'],
    ['HTTPS://Example.COM:443/a b?x=1#part', 'https://example.com/a%20b?x=1#part'],
  ])('canonicalizes an absolute web destination %s', (input, expected) => {
    expect(canonicalTranscriptExternalUrl(input)).toBe(expected);
    expect(transcriptExternalUrlSchema.parse(input)).toBe(expected);
  });

  it.each([
    '',
    'example.com/docs',
    '//example.com/docs',
    'https:///example.com',
    'https:////example.com/path',
    'http:///127.0.0.1/private',
    '/relative/docs',
    '#section',
    'mailto:person@example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'worksmith://task/1',
    'https://user:password@example.com/docs',
    'https://@example.com/docs',
    ' https://example.com/docs',
    'https://example.com/docs\n',
    'https:\\example.com\\docs',
    `https://example.com/${'x'.repeat(TRANSCRIPT_EXTERNAL_URL_MAX_LENGTH)}`,
  ])('refuses a non-web or unsafe destination %s', (input) => {
    expect(canonicalTranscriptExternalUrl(input)).toBeNull();
    expect(transcriptExternalUrlSchema.safeParse(input).success).toBe(false);
  });

  it('pins the one main-owned channel name', () => {
    expect(TRANSCRIPT_EXTERNAL_LINK_CHANNEL).toBe('worksmith-shell:open-transcript-link');
  });
});
