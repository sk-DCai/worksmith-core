import { describe, expect, it } from 'vitest';
import {
  agentActivityModelSelectionSchema,
  setAgentActivityModelRequestSchema,
  setAgentModelFollowsDefaultRequestSchema,
} from '../src/entities/agent-activity-model.js';

const selection = {
  providerId: 'anthropic',
  modelId: 'claude-sonnet-4-5',
  effort: 'medium',
  sourceId: 'account-two',
};
describe('activity-model storage protocol', () => {
  it('accepts only Chat/Tasks and explicit-null inheritance; unknown fields and sentinels fail', () => {
    for (const activity of ['chat', 'tasks'])
      expect(
        setAgentActivityModelRequestSchema.parse({ agentId: 'bot', activity, selection: null })
          .selection
      ).toBeNull();
    for (const request of [
      { agentId: 'bot', activity: 'routines', selection },
      { agentId: 'bot', activity: 'chat' },
      { agentId: 'bot', activity: 'chat', selection, provider: 'override' },
    ])
      expect(setAgentActivityModelRequestSchema.safeParse(request).success).toBe(false);
  });
  it('retains exact account identity and requires it only for personal providers', () => {
    expect(agentActivityModelSelectionSchema.parse(selection)).toEqual(selection);
    for (const choice of [
      { ...selection, sourceId: null },
      { ...selection, effort: 'automatic' },
      { ...selection, sourceId: '' },
      { ...selection, providerId: 'worksmith-managed' },
    ])
      expect(agentActivityModelSelectionSchema.safeParse(choice).success).toBe(false);
    expect(
      agentActivityModelSelectionSchema.parse({
        providerId: 'worksmith-managed',
        modelId: 'gpt-5.6-sol',
        effort: null,
        sourceId: null,
      }).sourceId
    ).toBeNull();
  });
  it('bounds the inheritance-intent write to a bot and boolean, with no model or authority payload', () => {
    expect(
      setAgentModelFollowsDefaultRequestSchema.parse({ agentId: 'bot', followsDefault: false })
    ).toEqual({ agentId: 'bot', followsDefault: false });
    expect(
      setAgentModelFollowsDefaultRequestSchema.safeParse({ agentId: 'bot', followsDefault: 'true' })
        .success
    ).toBe(false);
    expect(
      setAgentModelFollowsDefaultRequestSchema.safeParse({
        agentId: 'bot',
        followsDefault: true,
        sourceId: 'another-account',
      }).success
    ).toBe(false);
  });
});
