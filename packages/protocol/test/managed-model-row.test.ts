import { describe, expect, it } from 'vitest';
import {
  CANONICAL_MANAGED_MODEL_ID,
  MANAGED_PROVIDER_ID,
} from '../src/providers/managed-model-resolution.js';
import { MODEL_CATALOG } from '../src/providers/model-catalog.js';

/**
 * MANAGED-MODEL-1 (Saad, CL-1742): the managed row offers only what the managed
 * service honours, light and medium, never high. Its public id stays the same;
 * the name is the model it runs, GPT-6.1 Sol.
 */
describe('the managed catalogue row', () => {
  const managed = MODEL_CATALOG.filter((entry) => entry.providerId === MANAGED_PROVIDER_ID);

  it('retains GPT-6.1 Sol under the stable public id alongside reviewed Gateway choices', () => {
    expect(managed.length).toBeGreaterThan(1);
    expect(managed[0]).toMatchObject({
      modelId: CANONICAL_MANAGED_MODEL_ID,
      displayName: 'GPT-6.1 Sol',
      reasoningControl: 'openai-effort',
    });
  });

  it('offers light and medium only', () => {
    expect(managed[0]?.allowedEfforts).toEqual(['light', 'medium']);
  });

  it('keeps the managed alias capability entry after the ChatGPT row with that id is removed', () => {
    const aliasRows = MODEL_CATALOG.filter((entry) => entry.modelId === CANONICAL_MANAGED_MODEL_ID);
    expect(aliasRows).toEqual([managed[0]]);
    expect(aliasRows[0]).toMatchObject({
      image: false,
      file: false,
      audio: false,
    });
  });
});
