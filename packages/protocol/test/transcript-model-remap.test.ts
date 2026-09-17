import { describe, expect, it } from 'vitest';
import { transcriptBodySchema } from '../src/entities/transcript-message.js';
import {
  createTranscriptModelRemapBody,
  readTranscriptModelRemap,
  TRANSCRIPT_MODEL_REMAP_TEXT,
} from '../src/entities/transcript-model-remap.js';
import {
  CANONICAL_MANAGED_MODEL_ID,
  MANAGED_PROVIDER_ID,
  RETIRED_MANAGED_MODEL_IDS,
} from '../src/providers/managed-model-resolution.js';

describe('transcript model-remap body', () => {
  it.each(RETIRED_MANAGED_MODEL_IDS)('constructs and reads the exact %s event', (fromModelId) => {
    const body = createTranscriptModelRemapBody(fromModelId);

    expect(body).toEqual({
      v: 1,
      parts: [
        {
          type: 'model-remap',
          fromProviderId: MANAGED_PROVIDER_ID,
          fromModelId,
          toProviderId: MANAGED_PROVIDER_ID,
          toModelId: CANONICAL_MANAGED_MODEL_ID,
        },
      ],
      text: TRANSCRIPT_MODEL_REMAP_TEXT,
    });
    expect(readTranscriptModelRemap(body)).toEqual(body.parts[0]);
  });

  it.each([
    ['wrong source provider', { fromProviderId: 'anthropic' }],
    ['unknown source model', { fromModelId: 'anthropic/claude-opus-5' }],
    ['wrong target provider', { toProviderId: 'openai' }],
    ['wrong target model', { toModelId: 'gpt-5.6-terra' }],
    ['extra part field', { unexpected: true }],
  ])('refuses a part with %s', (_caseName, partOverride) => {
    const body = createTranscriptModelRemapBody(RETIRED_MANAGED_MODEL_IDS[0]);
    const malformed = transcriptBodySchema.parse({
      ...body,
      parts: [{ ...body.parts[0], ...partOverride }],
    });

    expect(readTranscriptModelRemap(malformed)).toBeNull();
  });

  it('refuses mismatched text, extra parts, and extra body fields', () => {
    const body = createTranscriptModelRemapBody(RETIRED_MANAGED_MODEL_IDS[0]);
    const variants = [
      { ...body, text: 'A different sentence.' },
      { ...body, parts: [...body.parts, { type: 'text', text: TRANSCRIPT_MODEL_REMAP_TEXT }] },
      { ...body, provenance: { epoch: 'epoch-1' } },
    ].map((candidate) => transcriptBodySchema.parse(candidate));

    expect(variants.map(readTranscriptModelRemap)).toEqual([null, null, null]);
  });

  it('rejects construction with an unlisted retired id', () => {
    expect(() => createTranscriptModelRemapBody('anthropic/claude-opus-5' as never)).toThrow();
  });
});
