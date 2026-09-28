import { describe, expect, it } from 'vitest';
import {
  BEDROCK_SOL_REASONING_EFFORTS,
  defaultEffortFor,
  EFFORT_IDS,
  mapEffortToProviderOption,
  providerDescriptorSchema,
  providerSelectionSchema,
} from '../src/index.js';

describe('Bedrock Sol model-specific effort boundary', () => {
  it.each(
    BEDROCK_SOL_REASONING_EFFORTS
  )('admits %s on Sol6 selections and descriptors', (reasoningEffort) => {
    const selection = {
      providerId: 'bedrock',
      modelId: 'us.openai.gpt-6-sol',
      options: { reasoningEffort },
    };
    expect(providerSelectionSchema.safeParse(selection).success).toBe(true);
    expect(
      providerDescriptorSchema.safeParse({
        ...selection,
        keyReference: 'safe-storage:provider:sol',
      }).success
    ).toBe(true);
  });
  it.each(['minimal', 'ultra', 'unknown'])('refuses unsupported %s', (reasoningEffort) => {
    expect(
      providerSelectionSchema.safeParse({
        providerId: 'bedrock',
        modelId: 'us.openai.gpt-6-sol',
        options: { reasoningEffort },
      }).success
    ).toBe(false);
  });
  it.each([
    'us.anthropic.claude-opus-5',
    'us.openai.gpt-5.6-sol',
    'openai.gpt-oss-120b-1:0',
  ])('does not widen %s options', (modelId) => {
    expect(
      providerSelectionSchema.safeParse({
        providerId: 'bedrock',
        modelId,
        options: { reasoningEffort: 'max' },
      }).success
    ).toBe(false);
  });
  it('maps the existing picker ladder exactly, without changing other model families', () => {
    expect(
      EFFORT_IDS.map((effort) => mapEffortToProviderOption(effort, 'bedrock-openai-effort'))
    ).toEqual(
      ['low', 'medium', 'high', 'xhigh', 'max'].map((reasoningEffort) => ({ reasoningEffort }))
    );
    expect(mapEffortToProviderOption('ultra', 'openai-effort')).toEqual({
      reasoningEffort: 'high',
    });
  });
});

// CL-782: each Bedrock reasoning route has its own default effort. Opus 5.5 runs
// at 'medium' ('high' is never its default); Sol keeps 'high' (L2-2e).
describe('defaultEffortFor', () => {
  it.each([
    ['bedrock', 'global.anthropic.claude-opus-5-5', 'medium'],
    ['bedrock', 'us.anthropic.claude-opus-5-5', 'medium'],
    ['bedrock', 'us.openai.gpt-6-sol', 'high'],
    ['bedrock', 'global.openai.gpt-6-sol', 'high'],
    ['bedrock', 'us.anthropic.claude-opus-5', undefined],
    ['worksmith-managed', 'global.anthropic.claude-opus-5-5', undefined],
    ['anthropic', 'claude-opus-5-5', undefined],
  ] as const)('%s %s defaults to %s', (providerId, modelId, effort) => {
    expect(defaultEffortFor(providerId, modelId)).toBe(effort);
  });
});
