import { describe, expect, it } from 'vitest';
import { artifactOriginalSchema, channelMap, PDF_PAGE_RENDER_LIMITS } from '../src/index.js';

const channel = channelMap.footprints.readArtifactWithOriginal;
const bytes = Uint8Array.from([37, 80, 68, 70, 45, 49, 46, 55]);
const content = {
  status: 'document',
  target: '/work/Invoice.pdf',
  byteLength: bytes.byteLength,
  document: {
    kind: 'prose',
    format: 'pdf',
    blocks: [],
    text: '',
    truncated: false,
    coverage: 'full',
  },
} as const;

describe('the combined artifact preview contract', () => {
  it('accepts only the existing task and target identity', () => {
    expect(channel.request.parse({ taskId: 'task', target: '/work/Invoice.pdf' })).toEqual({
      taskId: 'task',
      target: '/work/Invoice.pdf',
    });
    expect(
      channel.request.safeParse({ taskId: 'task', target: '/work/Invoice.pdf', version: 1 }).success
    ).toBe(false);
  });

  it('accepts binary bytes and rejects base64 strings', () => {
    const response = channel.response.parse({
      ok: true,
      value: { content, original: { kind: 'document', format: 'pdf', bytes } },
    });
    expect(response.ok && response.value.original).toEqual({
      kind: 'document',
      format: 'pdf',
      bytes,
    });
    expect(
      channel.response.safeParse({
        ok: true,
        value: {
          content,
          original: {
            kind: 'document',
            format: 'pdf',
            bytes: 'JVBERi0xLjc=',
          },
        },
      }).success
    ).toBe(false);
  });

  it.each([
    { ...content, status: 'document_refused', reason: 'malformed', document: undefined },
    { ...content, byteLength: bytes.byteLength + 1 },
    { ...content, document: { ...content.document, format: 'docx' } },
  ])('rejects an original that does not match its accepted content', (otherContent) => {
    expect(
      channel.response.safeParse({
        ok: true,
        value: { content: otherContent, original: { kind: 'document', format: 'pdf', bytes } },
      }).success
    ).toBe(false);
  });

  it('enforces the 64 MiB binary ceiling independently of the JSON cap', () => {
    expect(
      artifactOriginalSchema.safeParse({
        kind: 'document',
        format: 'pdf',
        bytes: new Uint8Array(PDF_PAGE_RENDER_LIMITS.maxDocumentBytes + 1),
      }).success
    ).toBe(false);
  });
});
