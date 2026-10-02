import { describe, expect, it } from 'vitest';
import { defaultEffortFor, MODEL_CATALOG } from '../src/index.js';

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
