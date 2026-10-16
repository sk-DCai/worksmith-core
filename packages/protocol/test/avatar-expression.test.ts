import { expect, it } from 'vitest';
import {
  agentCreateRequestSchema,
  agentPatchSchema,
  avatarExpressionSchema,
} from '../src/entities/agent.js';

it('validates every expression and rejects null, unknown and forged fields at the write boundary', () => {
  for (const avatarExpression of ['open', 'wide', 'happy', 'sleepy', 'wink']) {
    expect(avatarExpressionSchema.parse(avatarExpression)).toBe(avatarExpression);
    expect(agentPatchSchema.parse({ avatarExpression })).toEqual({ avatarExpression });
  }
  for (const avatarExpression of [null, '', 'angry', 1, {}, '<svg/>']) {
    expect(agentPatchSchema.safeParse({ avatarExpression }).success).toBe(false);
  }
  const oldCreate = {
    name: 'Receipts',
    avatarGlyph: 'B',
    accentColor: '#446699',
    description: 'Keeps receipts.',
    persona: 'Be careful.',
    defaultProviderId: 'openai',
    defaultModelId: 'gpt-5',
    defaultEffort: 'medium',
    approvalPosture: 'ask-before-changes',
  };
  expect(agentCreateRequestSchema.safeParse(oldCreate).success).toBe(true);
  expect(
    agentCreateRequestSchema.parse({ ...oldCreate, avatarExpression: 'happy' }).avatarExpression
  ).toBe('happy');
  expect(agentPatchSchema.safeParse({ avatarExpression: 'happy', archivedAt: null }).success).toBe(
    false
  );
});
