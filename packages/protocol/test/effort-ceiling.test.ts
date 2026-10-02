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
