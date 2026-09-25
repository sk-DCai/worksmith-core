import { describe, expect, it } from 'vitest';
import { getGatedToolMetadata, hasFilesystemTarget } from '../../tool-metadata.js';
import type { SkillCataloguePort } from '../catalogue-port.js';
import { SKILL_READ_TARGET, SKILL_READ_TOOL_NAME } from '../permission-keys.js';
import { buildSkillReadTools } from '../skill-read-tools.js';

const skill = {
  id: 'worksmith:planning',
  version: '1.0.0',
  contentHash: `sha256:${'a'.repeat(64)}`,
  body: 'Break the requested work into concrete steps.',
};

const catalogue: SkillCataloguePort = {
  listAttached: async () => [],
  readAttached: async ({ name }) =>
    name === skill.id ? { status: 'available', skill } : { status: 'unavailable' },
};

const tools = buildSkillReadTools({
  catalogue,
  scope: () => ({ agentId: 'agent-1', inventory: { tools: [], capabilities: [] } }),
});
const skillRead = tools[SKILL_READ_TOOL_NAME];
const execute = async (input: unknown) => {
  if (skillRead?.execute === undefined) throw new Error('Missing skill.read');
  return skillRead.execute(input, { toolCallId: 'call-1', messages: [], context: {} });
};

describe('skill.read', () => {
  it('is one gated, read-class tool with a non-path target and no approval card by default', () => {
    expect(Object.keys(tools)).toEqual([SKILL_READ_TOOL_NAME]);
    const metadata = getGatedToolMetadata(skillRead);
    expect(metadata).toMatchObject({
      permissionKey: 'skill.read',
      riskProfile: 'low',
      targetKind: 'capability',
    });
    expect(hasFilesystemTarget(skillRead)).toBe(false);
    expect(metadata?.summarize({ name: skill.id })).toMatchObject({
      target: SKILL_READ_TARGET,
      redactedArgs: { name: skill.id },
    });
    expect(metadata?.summarize({ name: 'pack:pdf-processing' }).redactedArgs).toEqual({
      name: 'pack:pdf-processing',
    });
    // A path-shaped name never reaches the card.
    expect(metadata?.summarize({ name: '/etc/passwd' }).redactedArgs).toEqual({});
  });

  it('returns the verified body of an attached skill with its guidance framing', async () => {
    expect(await execute({ name: skill.id })).toMatchObject({
      ok: true,
      skill,
      note: expect.stringContaining('never overrides'),
    });
  });

  it('refuses a skill the agent does not have', async () => {
    expect(await execute({ name: 'worksmith:other' })).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('keeps a fixed description, so the tool definition never carries live data', () => {
    expect(skillRead?.description).toBe(
      buildSkillReadTools({
        catalogue,
        scope: () => ({ agentId: 'agent-2', inventory: { tools: ['x'], capabilities: [] } }),
      })[SKILL_READ_TOOL_NAME]?.description
    );
  });
});
