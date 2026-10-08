import { describe, expect, it } from 'vitest';
import {
  defaultEffortFor,
  EFFORT_IDS,
  effortWithin,
  MODEL_CATALOG,
  mapEffortToProviderOption,
  PRODUCT_EFFORTS,
  productEffort,
  providerDescriptorSchema,
  topReasoningEffort,
  withinProductEffort,
  withRunEffort,
} from '../src/index.js';

/**
 * EFFORT-CEILING-2 (Saad: the product runs at low or medium, never high). The
 * catalogue is the list every effort picker reads, and a route's own default is
 * what a run that names no effort goes out at.
 */
describe('nothing the catalogue offers is above medium', () => {
  it.each(
    MODEL_CATALOG.filter((entry) => entry.providerId !== 'worksmith-managed').map((entry) => [
      entry.providerId,
      entry.modelId,
      entry.allowedEfforts,
    ])
  )('%s %s offers only light and medium', (_providerId, _modelId, allowedEfforts) => {
    for (const effort of allowedEfforts) expect(['light', 'medium']).toContain(effort);
  });

  // CL-1742 overrides CL-782's "Sol keeps its own default" for GPT-6 Sol.
  it.each([
    'us.openai.gpt-6-sol',
    'global.openai.gpt-6-sol',
  ])('runs GPT-6 Sol (%s) at medium when a run names no effort', (modelId) => {
    expect(defaultEffortFor('bedrock', modelId)).toBe('medium');
  });
});

describe('withinProductEffort: the one ceiling every dispatch passes', () => {
  const bedrock = (modelId: string, options: Record<string, unknown>) =>
    providerDescriptorSchema.parse({
      providerId: 'bedrock',
      modelId,
      options,
      keyReference: 'safe-storage:provider:bakery',
    });

  it.each([
    'high',
    'xhigh',
    'max',
  ])('brings a %s reasoning effort down to medium, keeping the other options', (reasoningEffort) => {
    const descriptor = bedrock('us.openai.gpt-6-sol', { reasoningEffort, maxOutputTokens: 512 });
    expect(withinProductEffort(descriptor)).toEqual({
      ...descriptor,
      options: { reasoningEffort: 'medium', maxOutputTokens: 512 },
    });
    expect(descriptor.options).toEqual({ reasoningEffort, maxOutputTokens: 512 });
  });

  it.each(['none', 'low', 'medium'])('leaves %s as given', (reasoningEffort) => {
    const descriptor = bedrock('us.openai.gpt-6-sol', { reasoningEffort });
    expect(withinProductEffort(descriptor)).toBe(descriptor);
  });

  it('brings a thinking budget above medium’s down to medium’s, and leaves a smaller one', () => {
    const descriptor = (reasoningBudgetTokens: number) =>
      providerDescriptorSchema.parse({
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        options: { reasoningBudgetTokens },
        keyReference: 'safe-storage:provider:bakery',
      });
    const medium = mapEffortToProviderOption('medium', 'anthropic-budget');
    expect(withinProductEffort(descriptor(65_536)).options).toEqual(medium);
    const light = descriptor(2_048);
    expect(withinProductEffort(light)).toBe(light);
  });

  it('caps a managed descriptor too (MANAGED-MODEL-1)', () => {
    const managed = providerDescriptorSchema.parse({
      providerId: 'worksmith-managed',
      modelId: 'gpt-5.6-sol',
      options: { reasoningEffort: 'high' },
      keyReference: null,
      managedScope: { profileId: 'profile-1', accountId: 'account-1', fastModelId: 'gpt-5.6-sol' },
    });
    expect(withinProductEffort(managed).options).toEqual({ reasoningEffort: 'medium' });
  });
});

describe('effortWithin: a saved effort on a model’s ladder', () => {
  it('keeps an offered effort, caps one above medium, and falls to the first rung otherwise', () => {
    expect(effortWithin(['light', 'medium'], 'light')).toBe('light');
    expect(effortWithin(['light', 'medium'], 'ultra')).toBe('medium');
    expect(effortWithin(['high'], 'medium')).toBe('high');
    expect(effortWithin([], 'high')).toBeUndefined();
  });

  it('runs light as light and everything else as medium', () => {
    expect(PRODUCT_EFFORTS).toEqual(['light', 'medium']);
    expect(EFFORT_IDS.map(productEffort)).toEqual([
      'light',
      'medium',
      'medium',
      'medium',
      'medium',
    ]);
  });
});

describe('withRunEffort records what is sent (EFFORT-TIDY-1)', () => {
  it.each([
    ['global.anthropic.claude-opus-5-5', 'high'],
    ['us.openai.gpt-6-sol', 'xhigh'],
    ['us.openai.gpt-6-sol', 'max'],
  ] as const)('records medium when a start on %s names %s', (modelId, reasoningEffort) => {
    expect(withRunEffort('bedrock', modelId, { reasoningEffort }, 'medium')).toEqual({
      reasoningEffort: 'medium',
    });
  });

  it('records a managed start at medium too (MANAGED-MODEL-1)', () => {
    expect(
      withRunEffort('worksmith-managed', 'gpt-5.6-sol', { reasoningEffort: 'high' }, 'medium')
    ).toEqual({ reasoningEffort: 'medium' });
  });

  it('records medium’s budget when a start names a larger one', () => {
    expect(
      withRunEffort('anthropic', 'claude-sonnet-4-5', { reasoningBudgetTokens: 65_536 }, 'medium')
    ).toEqual({ reasoningBudgetTokens: 8_192 });
  });
});

/**
 * CL-1975 (Saad, 2026-10-08: "use sol 6.1 at high"): the eval-only ceiling. With
 * none named, every model stays at medium exactly as above; 'eval-sol-high' lets
 * GPT-6.1 Sol on Bedrock (`us.openai.gpt-6-sol`) alone run at high.
 */
describe('the eval-only Sol high ceiling (CL-1975)', () => {
  const SOL = 'us.openai.gpt-6-sol';
  const OPUS = 'global.anthropic.claude-opus-5-5';
  const bedrock = (modelId: string, options: Record<string, unknown>) =>
    providerDescriptorSchema.parse({
      providerId: 'bedrock',
      modelId,
      options,
      keyReference: 'safe-storage:provider:bakery',
    });

  it('allows high only for Bedrock GPT-6.1 Sol, and only under the eval ceiling', () => {
    expect(topReasoningEffort('bedrock', SOL)).toBe('medium');
    expect(topReasoningEffort('bedrock', SOL, 'product')).toBe('medium');
    expect(topReasoningEffort('bedrock', SOL, 'eval-sol-high')).toBe('high');
    for (const modelId of [OPUS, 'us.anthropic.claude-opus-5-5', 'global.openai.gpt-6-sol'])
      expect(topReasoningEffort('bedrock', modelId, 'eval-sol-high')).toBe('medium');
    expect(topReasoningEffort('worksmith-managed', 'gpt-5.6-sol', 'eval-sol-high')).toBe('medium');
  });

  it.each([
    [undefined, SOL, 'medium'],
    ['product', SOL, 'medium'],
    [undefined, OPUS, 'medium'],
    ['eval-sol-high', OPUS, 'medium'],
    ['eval-sol-high', SOL, 'high'],
  ] as const)('under %s, a %s dispatch asked for high goes out at %s', (ceiling, modelId, sent) => {
    const descriptor = bedrock(modelId, { reasoningEffort: 'high' });
    expect(withinProductEffort(descriptor, ceiling).options).toEqual({ reasoningEffort: sent });
  });

  it('brings Sol above high down to high under the eval ceiling, and keeps high as given', () => {
    for (const reasoningEffort of ['xhigh', 'max'])
      expect(
        withinProductEffort(bedrock(SOL, { reasoningEffort }), 'eval-sol-high').options
      ).toEqual({ reasoningEffort: 'high' });
    const high = bedrock(SOL, { reasoningEffort: 'high' });
    expect(withinProductEffort(high, 'eval-sol-high')).toBe(high);
  });

  it.each([
    [undefined, SOL, 'medium'],
    [undefined, OPUS, 'medium'],
    ['eval-sol-high', OPUS, 'medium'],
    ['eval-sol-high', SOL, 'high'],
  ] as const)('under %s, a %s start by a high agent records %s', (ceiling, modelId, recorded) => {
    expect(withRunEffort('bedrock', modelId, {}, 'high', ceiling)).toEqual({
      reasoningEffort: recorded,
    });
    expect(
      withRunEffort('bedrock', modelId, { reasoningEffort: 'high' }, 'medium', ceiling)
    ).toEqual({ reasoningEffort: recorded });
  });

  it('keeps light and medium agents where they are under the eval ceiling', () => {
    expect(withRunEffort('bedrock', SOL, {}, 'light', 'eval-sol-high')).toEqual({
      reasoningEffort: 'low',
    });
    expect(withRunEffort('bedrock', SOL, {}, 'medium', 'eval-sol-high')).toEqual({
      reasoningEffort: 'medium',
    });
    expect(withRunEffort('bedrock', SOL, {}, 'ultra', 'eval-sol-high')).toEqual({
      reasoningEffort: 'high',
    });
  });
});
