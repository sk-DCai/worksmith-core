import { describe, expect, it } from 'vitest';
import { agentCreateRequestSchema, ONBOARDING_KIND_IDS } from '../src/index.js';

const request = {
  name: 'Specialist',
  avatarGlyph: 'S',
  accentColor: '#355070',
  description: 'Helps with my work.',
  persona: 'Follow my instructions.',
  defaultProviderId: 'ollama',
  defaultModelId: 'local-model',
  defaultEffort: 'medium',
  approvalPosture: 'ask-before-changes',
  onboard: false,
};

describe('agent creation kind', () => {
  it.each(ONBOARDING_KIND_IDS)('accepts %s without onboarding', (kind) => {
    expect(agentCreateRequestSchema.parse({ ...request, kind })).toEqual({ ...request, kind });
  });
  it('keeps creation without a kind unchanged', () => {
    expect(agentCreateRequestSchema.parse(request)).toEqual(request);
  });
  it.each(['unknown', '', null, true])('rejects an unknown kind: %s', (kind) => {
    expect(agentCreateRequestSchema.safeParse({ ...request, kind }).success).toBe(false);
  });
});
