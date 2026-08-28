import { describe, expect, it } from 'vitest';
import {
  agentModalityMatrixSchema,
  modalitySelectionSchema,
  resolveMediaModality,
} from '../src/runtime/modality.js';

const openrouterImage = { providerId: 'openrouter', modelId: 'google/gemini-image' } as const;
const groqStt = { providerId: 'groq', modelId: 'whisper-large-v3' } as const;

describe('agentModalityMatrixSchema', () => {
  it('accepts a partial matrix and an empty one', () => {
    expect(agentModalityMatrixSchema.parse({})).toEqual({});
    expect(agentModalityMatrixSchema.parse({ 'image-gen': openrouterImage })).toEqual({
      'image-gen': openrouterImage,
    });
  });

  it('rejects chat — the main pair lives on the agent, not in the matrix', () => {
    expect(() => agentModalityMatrixSchema.parse({ chat: openrouterImage })).toThrowError();
  });

  it('rejects unknown modality keys and unknown providers', () => {
    expect(() => agentModalityMatrixSchema.parse({ 'audio-gen': groqStt })).toThrowError();
    expect(() =>
      modalitySelectionSchema.parse({ providerId: 'not-a-provider', modelId: 'x' })
    ).toThrowError();
  });
});

describe('resolveMediaModality', () => {
  it('prefers the agent selection over the workspace default', () => {
    const resolution = resolveMediaModality('stt', { stt: groqStt }, { stt: openrouterImage });
    expect(resolution).toEqual({ kind: 'agent', selection: groqStt });
  });

  it('inherits from workspace defaults when the agent is silent', () => {
    const resolution = resolveMediaModality('image-gen', {}, { 'image-gen': openrouterImage });
    expect(resolution).toEqual({ kind: 'inherited', selection: openrouterImage });
  });

  it('reports an honest absence — never a silent fallback to the chat model', () => {
    expect(resolveMediaModality('video-gen', {}, {})).toEqual({
      kind: 'unavailable',
      modality: 'video-gen',
    });
  });
});
