import { describe, expect, it } from 'vitest';
import { agentKindSchema } from '../src/entities/agent-kind.js';

const website = {
  id: 'website',
  name: 'Website',
  description: 'Build a website in the agent workspace.',
  skills: ['worksmith:website'],
  instructions: 'Build a website and check the result.',
  folder: 'website',
  // Light or medium only (EFFORT-TIDY-1); this fixture said high.
  model: { modelId: 'gpt-6-sol', effort: 'medium' },
  proposedPosture: 'full-access',
  apps: [],
} as const;

describe('agent kind schema', () => {
  it('accepts a complete strict specialist definition', () => {
    expect(agentKindSchema.parse(website)).toEqual(website);
    expect(agentKindSchema.safeParse({ ...website, folder: 'ask' }).success).toBe(true);
  });

  it('rejects unknown keys and incomplete model data', () => {
    expect(agentKindSchema.safeParse({ ...website, hiddenGrant: true }).success).toBe(false);
    expect(
      agentKindSchema.safeParse({ ...website, model: { ...website.model, providerId: 'bedrock' } })
        .success
    ).toBe(false);
    expect(agentKindSchema.safeParse({ ...website, model: { modelId: 'gpt-6-sol' } }).success).toBe(
      false
    );
  });

  it('enforces the persona limit and canonical skill IDs', () => {
    expect(agentKindSchema.safeParse({ ...website, instructions: 'x'.repeat(2000) }).success).toBe(
      true
    );
    expect(agentKindSchema.safeParse({ ...website, instructions: 'x'.repeat(2001) }).success).toBe(
      false
    );
    expect(agentKindSchema.safeParse({ ...website, skills: ['website'] }).success).toBe(false);
    expect(
      agentKindSchema.safeParse({ ...website, skills: ['worksmith:website', 'worksmith:website'] })
        .success
    ).toBe(false);
  });

  it('allows only a safe single folder component or ask', () => {
    for (const folder of ['../outside', 'one/two', '.', '..', '/tmp', 'bad\\folder', '']) {
      expect(agentKindSchema.safeParse({ ...website, folder }).success).toBe(false);
    }
  });

  it('bounds labels and rejects duplicate or malformed app slugs', () => {
    expect(agentKindSchema.safeParse({ ...website, name: 'x'.repeat(61) }).success).toBe(false);
    expect(agentKindSchema.safeParse({ ...website, description: 'x'.repeat(201) }).success).toBe(
      false
    );
    expect(agentKindSchema.safeParse({ ...website, apps: ['gmail', 'gmail'] }).success).toBe(false);
    expect(agentKindSchema.safeParse({ ...website, apps: ['../gmail'] }).success).toBe(false);
  });
});

describe('a kind’s effort (EFFORT-TIDY-1)', () => {
  it.each(['high', 'extra-high', 'ultra'])('refuses %s, above what the product runs', (effort) => {
    expect(
      agentKindSchema.safeParse({ ...website, model: { modelId: 'gpt-6-sol', effort } }).success
    ).toBe(false);
  });
});
