import { afterEach, describe, expect, it } from 'vitest';
import {
  releaseSkillRunBudget,
  reserveSkillRunCharacters,
} from '../../tools/skills/skill-run-budget.js';
import type { SkillContextProvider, SkillContextRequest } from '../skill-context-port.js';
import { loadMentionedSkills, mentionedSkillNames } from '../skill-mentions.js';

const runId = 'runtime-skill-mentions-test';
const request: SkillContextRequest = {
  runId,
  agentId: 'agent-1',
  conversationId: 'conversation-1',
};
afterEach(() => releaseSkillRunBudget(runId));

const skill = (id: string, body: string) => ({
  id,
  version: '1.0.0',
  contentHash: `sha256:${'a'.repeat(64)}`,
  body,
});

const provider: SkillContextProvider = {
  loadAvailableSkillsContext: async () => null,
  readAttachedSkill: async ({ name }) => ({ status: 'available', skill: skill(name, 'read me') }),
};

describe('mentioned skill loading', () => {
  it('accepts a digit-first canonical short name', () => {
    expect(
      mentionedSkillNames('Use /2fa now', [{ name: 'worksmith:2fa', description: 'Two-factor' }])
    ).toEqual(['worksmith:2fa']);
  });

  it('loads four small verified mentions without a count cap', async () => {
    const names = ['worksmith:one', 'worksmith:two', 'worksmith:three', 'worksmith:four'];
    const result = await loadMentionedSkills(provider, request, names);
    expect(result.context?.skills.map(({ id }) => id)).toEqual(names);
    expect(result.sections.map(({ name }) => name)).toEqual(
      names.map((id) => `volatile:skill:${id}`)
    );
    expect(result.refusals).toEqual([]);
  });

  it('makes a shared tool-read overage visible to the model and durable fragment lane', async () => {
    expect(reserveSkillRunCharacters(request, 10_998)).toMatchObject({ ok: true });
    const result = await loadMentionedSkills(provider, request, ['worksmith:planning']);
    expect(result.context).toBeNull();
    expect(result.refusals).toEqual([
      'Skill worksmith:planning was NOT loaded: the remaining skill text budget for this run is too small.',
    ]);
    expect(result.sections).toEqual([
      {
        name: 'volatile:skill-refused:worksmith:planning',
        text: result.refusals[0],
      },
    ]);
  });

  it('records an unavailable or mismatched selected id instead of silently dropping it', async () => {
    const names = ['pack:detached', 'pack:disabled', 'pack:removed', 'pack:changed'];
    const unavailable: SkillContextProvider = {
      loadAvailableSkillsContext: async () => null,
      readAttachedSkill: async ({ name }) =>
        name === 'pack:changed'
          ? { status: 'available', skill: skill('pack:other', 'wrong body') }
          : { status: 'unavailable' },
    };
    const result = await loadMentionedSkills(unavailable, request, names);
    expect(result.sections.map(({ name }) => name)).toEqual(
      names.map((name) => `volatile:skill-refused:${name}`)
    );
    expect(result.refusals).toHaveLength(names.length);
    expect(result.refusals.every((line) => line.includes('was NOT loaded:'))).toBe(true);
  });

  it('labels a mixed verified context as installed when it contains a pack', async () => {
    const result = await loadMentionedSkills(provider, request, ['worksmith:one', 'pack:two']);
    expect(result.context?.kind).toBe('verified-installed');
    expect(result.context?.skills.map(({ id }) => id)).toEqual(['worksmith:one', 'pack:two']);
  });
});
