import { describe, expect, it } from 'vitest';
import { agentCreateRequestSchema, agentPatchSchema, agentSchema } from '../src/index.js';

const createRequest = {
  name: 'Local QA',
  avatarGlyph: 'Q',
  accentColor: '#123456',
  description: 'Exercises exact local routing.',
  persona: 'Be exact.',
  defaultProviderId: 'ollama',
  defaultModelId: 'llama3.1:latest',
  defaultEffort: 'high',
  approvalPosture: 'ask-before-changes',
} as const;

describe('agent default provider/model identity', () => {
  it('requires an exact pair for every create', () => {
    expect(agentCreateRequestSchema.safeParse(createRequest).success).toBe(true);
    const { defaultProviderId: _, ...modelOnly } = createRequest;
    expect(agentCreateRequestSchema.safeParse(modelOnly).success).toBe(false);
  });

  it('requires provider and model to change atomically', () => {
    expect(
      agentPatchSchema.safeParse({
        defaultProviderId: 'ollama',
        defaultModelId: 'glm-ocr:latest',
      }).success
    ).toBe(true);
    expect(agentPatchSchema.safeParse({ defaultModelId: 'glm-ocr:latest' }).success).toBe(false);
    expect(agentPatchSchema.safeParse({ defaultProviderId: 'ollama' }).success).toBe(false);
  });

  it('round-trips an unresolved legacy row without inventing a provider', () => {
    const row = agentSchema.parse({
      ...createRequest,
      id: 'legacy-agent',
      defaultProviderId: null,
      defaultModelId: 'Retired model (legacy)',
      paused: false,
      createdAt: '2026-08-05T00:00:00.000Z',
      updatedAt: '2026-08-05T00:00:00.000Z',
    });
    expect(row.defaultProviderId).toBeNull();
    expect(row.defaultModelId).toBe('Retired model (legacy)');
  });
});
