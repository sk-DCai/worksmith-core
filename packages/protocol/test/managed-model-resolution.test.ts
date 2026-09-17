import { describe, expect, it } from 'vitest';
import {
  CANONICAL_MANAGED_MODEL_ID,
  MANAGED_PROVIDER_ID,
  RETIRED_MANAGED_MODEL_IDS,
  resolveManagedModelId,
} from '../src/providers/managed-model-resolution.js';

describe('resolveManagedModelId', () => {
  it('pins the complete retired managed alias set', () => {
    expect(RETIRED_MANAGED_MODEL_IDS).toEqual([
      'anthropic/claude-sonnet-4.6',
      'anthropic/claude-haiku-4.5',
    ]);
  });

  it.each(RETIRED_MANAGED_MODEL_IDS)('maps managed %s to Sol', (modelId) => {
    expect(resolveManagedModelId(MANAGED_PROVIDER_ID, modelId)).toBe(CANONICAL_MANAGED_MODEL_ID);
  });

  it.each([
    [MANAGED_PROVIDER_ID, CANONICAL_MANAGED_MODEL_ID],
    [MANAGED_PROVIDER_ID, 'future-managed-model'],
    ['bedrock', 'us.openai.gpt-5.6-sol'],
    ['anthropic', 'claude-sonnet-4.6'],
    ['openrouter', 'anthropic/claude-haiku-4.5'],
  ])('leaves %s / %s byte-identical', (providerId, modelId) => {
    expect(resolveManagedModelId(providerId, modelId)).toBe(modelId);
  });

  it('retains runtime provider and model validation', () => {
    expect(() => resolveManagedModelId('not-a-provider', 'model')).toThrow();
    expect(() => resolveManagedModelId(MANAGED_PROVIDER_ID, 'https://model.example')).toThrow();
  });
});
