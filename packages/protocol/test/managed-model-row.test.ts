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

  it('keeps the ChatGPT seat row that shares its id apart: own name, same capability flags', () => {
    const seat = MODEL_CATALOG.find(
      (entry) =>
        entry.providerId === 'openai-chatgpt' && entry.modelId === CANONICAL_MANAGED_MODEL_ID
    );
    expect(seat?.displayName).toBe('GPT-5.6 Sol (ChatGPT)');
    expect({ image: seat?.image, file: seat?.file, audio: seat?.audio }).toEqual({
      image: managed[0]?.image,
      file: managed[0]?.file,
      audio: managed[0]?.audio,
    });
  });
});
