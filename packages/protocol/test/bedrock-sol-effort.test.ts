import { describe, expect, it } from 'vitest';
import {
  BEDROCK_SOL_REASONING_EFFORTS,
  defaultEffortFor,
  EFFORT_IDS,
  mapEffortToProviderOption,
  productReasoningEffort,
  providerDescriptorSchema,
  providerSelectionSchema,
  sentEffortFor,
  withRouteDefaultEffort,
  withRunEffort,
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
// at 'medium' ('high' is never its default); GPT-6 Sol too since CL-1742 (it
// kept 'high' under L2-2e until then).
describe('defaultEffortFor', () => {
  it.each([
    ['bedrock', 'global.anthropic.claude-opus-5-5', 'medium'],
    ['bedrock', 'us.anthropic.claude-opus-5-5', 'medium'],
    ['bedrock', 'us.openai.gpt-6-sol', 'medium'],
    ['bedrock', 'global.openai.gpt-6-sol', 'medium'],
    ['bedrock', 'us.anthropic.claude-opus-5', undefined],
    ['worksmith-managed', 'global.anthropic.claude-opus-5-5', undefined],
    ['anthropic', 'claude-opus-5-5', undefined],
  ] as const)('%s %s defaults to %s', (providerId, modelId, effort) => {
    expect(defaultEffortFor(providerId, modelId)).toBe(effort);
  });
});

// EFFORT-DESCRIPTOR-1: a run's record names the effort its route sends by default.
describe('withRouteDefaultEffort', () => {
  it.each([
    ['global.anthropic.claude-opus-5-5', 'medium'],
    ['us.openai.gpt-6-sol', 'medium'],
  ] as const)('writes the default the %s route sends', (modelId, effort) => {
    const options = { maxOutputTokens: 1024 };
    expect(withRouteDefaultEffort('bedrock', modelId, options)).toEqual({
      maxOutputTokens: 1024,
      reasoningEffort: effort,
    });
    expect(options).toEqual({ maxOutputTokens: 1024 });
  });
  it('keeps an effort the selection already names', () => {
    const options = { reasoningEffort: 'low' as const };
    expect(withRouteDefaultEffort('bedrock', 'global.anthropic.claude-opus-5-5', options)).toBe(
      options
    );
  });
  it.each([
    ['bedrock', 'us.anthropic.claude-opus-5'],
    ['bedrock', 'us.openai.gpt-5.6-sol'],
    ['worksmith-managed', 'global.anthropic.claude-opus-5-5'],
    ['anthropic', 'claude-opus-5-5'],
  ] as const)('leaves %s %s, which has no route default, as given', (providerId, modelId) => {
    const options = {};
    expect(withRouteDefaultEffort(providerId, modelId, options)).toBe(options);
  });
});

// EFFORT-HONOUR-1: a run that names no effort takes its agent's, low or medium.
describe('withRunEffort', () => {
  it.each([
    ['light', 'low'],
    ['medium', 'medium'],
    ['high', 'medium'],
    ['extra-high', 'medium'],
    ['ultra', 'medium'],
  ] as const)('runs an agent stored at %s at %s', (agentEffort, effort) => {
    expect(productReasoningEffort(agentEffort)).toBe(effort);
    for (const modelId of ['global.anthropic.claude-opus-5-5', 'us.openai.gpt-6-sol']) {
      expect(withRunEffort('bedrock', modelId, {}, agentEffort)).toEqual({
        reasoningEffort: effort,
      });
    }
  });
  it('keeps an effort the selection already names', () => {
    const options = { reasoningEffort: 'medium' as const };
    expect(withRunEffort('bedrock', 'us.openai.gpt-6-sol', options, 'light')).toBe(options);
  });
  it('leaves a route with no effort default as given', () => {
    const options = { maxOutputTokens: 1024 };
    expect(withRunEffort('anthropic', 'claude-opus-4-1', options, 'light')).toBe(options);
  });
  it('takes the route default when no agent effort is known', () => {
    expect(withRunEffort('bedrock', 'us.openai.gpt-6-sol', {}, undefined)).toEqual({
      reasoningEffort: 'medium',
    });
  });
  it('names the effort each Bedrock route sends: the run’s, its default, or GPT-5.6 Sol’s only high', () => {
    expect(sentEffortFor('bedrock', 'us.openai.gpt-6-sol', 'low')).toBe('low');
    expect(sentEffortFor('bedrock', 'us.openai.gpt-6-sol', undefined)).toBe('medium');
    expect(sentEffortFor('bedrock', 'global.anthropic.claude-opus-5-5', undefined)).toBe('medium');
    expect(sentEffortFor('bedrock', 'us.openai.gpt-5.6-sol', 'low')).toBe('high');
    expect(sentEffortFor('bedrock', 'openai.gpt-oss-120b-1:0', undefined)).toBeUndefined();
  });
});
