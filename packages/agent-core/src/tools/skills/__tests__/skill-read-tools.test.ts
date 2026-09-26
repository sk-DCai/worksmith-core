import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { getGatedToolMetadata, hasFilesystemTarget } from '../../tool-metadata.js';
import type { SkillCataloguePort } from '../catalogue-port.js';
import { SKILL_READ_TARGET, SKILL_READ_TOOL_NAME } from '../permission-keys.js';
import { buildSkillReadTools } from '../skill-read-tools.js';
import { releaseSkillRunBudget } from '../skill-run-budget.js';

const runId = 'runtime-skill-read-tool-test';
afterEach(() => releaseSkillRunBudget(runId));

const skill = {
  id: 'worksmith:planning',
  version: '1.0.0',
  contentHash: `sha256:${'a'.repeat(64)}`,
  body: 'Break the requested work into concrete steps.',
};

const pack = { ...skill, id: 'pack:pdf-processing', body: 'Extract the tables first.' };

const catalogue: SkillCataloguePort = {
  listAttached: async () => [],
  readAttached: async ({ name }) => {
    const found = [skill, pack].find((candidate) => candidate.id === name);
    return found ? { status: 'available', skill: found } : { status: 'unavailable' };
  },
};

const tools = buildSkillReadTools({
  catalogue,
  scope: () => ({ runId, agentId: 'agent-1', inventory: { tools: [], capabilities: [] } }),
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

  it('names where the guidance came from: first-party or a folder the person installed', async () => {
    const firstParty = await execute({ name: skill.id });
    const installed = await execute({ name: pack.id });
    expect(firstParty).toMatchObject({ note: expect.stringMatching(/^Verified first-party/u) });
    expect(installed).toMatchObject({
      ok: true,
      skill: pack,
      note: expect.stringMatching(
        /^Workflow guidance from a skill the person installed from a folder\./u
      ),
    });
    expect(installed).toMatchObject({ note: expect.stringContaining('grants no') });
    expect(installed).not.toMatchObject({ note: expect.stringContaining('first-party') });
  });

  it('frames a verified installed reference with its source when read as a file', async () => {
    const bytes = new TextEncoder().encode('Check the totals.');
    const fileCatalogue: SkillCataloguePort = {
      ...catalogue,
      readAttachedFile: async () => ({
        status: 'available',
        file: {
          path: 'references/checklist.md',
          bytes,
          size: bytes.length,
          sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          folderHash: `sha256:${'b'.repeat(64)}`,
        },
      }),
    };
    const fileTool = buildSkillReadTools({
      catalogue: fileCatalogue,
      scope: () => ({ runId, agentId: 'agent-1', inventory: { tools: [], capabilities: [] } }),
    })[SKILL_READ_TOOL_NAME];
    if (!fileTool?.execute) throw new Error('Missing skill.read');
    expect(
      await fileTool.execute(
        { name: pack.id, path: 'references/checklist.md' },
        { toolCallId: 'call-file', messages: [], context: {} }
      )
    ).toMatchObject({
      ok: true,
      file: { skill: pack.id, text: 'Check the totals.' },
      note: expect.stringContaining('installed from a folder'),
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
