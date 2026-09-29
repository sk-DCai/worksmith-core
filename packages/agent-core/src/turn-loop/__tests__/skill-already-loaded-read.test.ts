import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { SkillCataloguePort } from '../../tools/skills/catalogue-port.js';
import { SKILL_READ_TOOL_NAME } from '../../tools/skills/permission-keys.js';
import { buildSkillReadTools } from '../../tools/skills/skill-read-tools.js';
import {
  releaseSkillRunBudget,
  reserveSkillReadCharacters,
  reserveSkillRunCharacters,
} from '../../tools/skills/skill-run-budget.js';
import type { SkillContextProvider, SkillContextRequest } from '../skill-context-port.js';
import { loadMentionedSkills } from '../skill-mentions.js';

// L6-1's proof: an attached ~5.5k pack is eager-loaded in full, then the model
// calls skill.read for it in the same turn. Since SKILL-BUDGET-1 a placed body
// charges the instructions lane and skill.read charges the on-demand lane.
const runId = 'runtime-skill-already-loaded-test';
const agentId = 'agent-1';
const request: SkillContextRequest = { runId, agentId, conversationId: 'conversation-1' };
afterEach(() => releaseSkillRunBudget(runId));

const skill = (id: string, body: string, hash = 'a') => ({
  id,
  version: '2.0.0',
  contentHash: `sha256:${hash.repeat(64)}`,
  body,
});
const spreadsheets = skill('worksmith:spreadsheets', 's'.repeat(5_545));
const other = skill('pack:big-report', 'r'.repeat(5_500), 'c');

function catalogue(bodies: readonly ReturnType<typeof skill>[]) {
  let current = bodies;
  const port: SkillCataloguePort & SkillContextProvider = {
    loadAvailableSkillsContext: async () => null,
    listAttached: async () => [],
    readAttached: async ({ name }) => {
      const found = current.find((candidate) => candidate.id === name);
      return found ? { status: 'available', skill: found } : { status: 'unavailable' };
    },
    readAttachedSkill: async ({ name }) => port.readAttached({ ...request, name, inventory }),
  };
  return { port, replace: (next: readonly ReturnType<typeof skill>[]) => (current = next) };
}
const inventory = { tools: [], capabilities: [] };

function skillRead(port: SkillCataloguePort) {
  const tool = buildSkillReadTools({
    catalogue: port,
    scope: () => ({ runId, agentId, inventory }),
  })[SKILL_READ_TOOL_NAME];
  return async (input: unknown) => {
    if (tool?.execute === undefined) throw new Error('Missing skill.read');
    return tool.execute(input, { toolCallId: 'call-1', messages: [], context: {} });
  };
}

const loadedSoFar = () => reserveSkillRunCharacters(request, 0).loadedThisTurn;
const readSoFar = () => reserveSkillReadCharacters(request, 0).loadedThisTurn;

describe('skill.read of a skill already loaded in full this turn', () => {
  it('succeeds without resending the body or charging the budget again', async () => {
    const { port } = catalogue([spreadsheets]);
    const eager = await loadMentionedSkills(port, request, [spreadsheets.id]);
    expect(eager.refusals).toEqual([]);
    expect(loadedSoFar()).toBe(5_545);

    const result = await skillRead(port)({ name: spreadsheets.id });

    // ok: true is what makes the run's receipt, and so its Log row, a done read.
    expect(result).toEqual({
      ok: true,
      alreadyLoaded: {
        skill: spreadsheets.id,
        version: spreadsheets.version,
        contentHash: spreadsheets.contentHash,
      },
      message: `Skill ${spreadsheets.id} is already in your instructions for this turn, in full. Follow it from there; its body is not sent again.`,
    });
    expect(JSON.stringify(result)).not.toContain(spreadsheets.body);
    expect(loadedSoFar()).toBe(5_545);
    expect(readSoFar()).toBe(0);
  });

  it('still refuses a different skill whose body truly exceeds the on-demand budget', async () => {
    const { port } = catalogue([spreadsheets, other]);
    await loadMentionedSkills(port, request, [spreadsheets.id]);
    expect(reserveSkillReadCharacters(request, 60_000).ok).toBe(true);

    expect(await skillRead(port)({ name: other.id })).toEqual({
      ok: false,
      refused: 'over-budget',
      skill: other.id,
      size: 5_500,
      reason: 'The skill body exceeds the remaining skill text budget for this run.',
      budget: 64_000,
      loadedThisTurn: 60_000,
      message:
        'This run has already read 60,000 of 64,000 characters of skill text. Use what is already loaded; do not retry this read in this run.',
    });
  });

  it('charges a changed body of the same skill as a new on-demand read', async () => {
    const { port, replace } = catalogue([spreadsheets]);
    await loadMentionedSkills(port, request, [spreadsheets.id]);
    replace([skill(spreadsheets.id, 't'.repeat(5_545), 'e')]);

    expect(await skillRead(port)({ name: spreadsheets.id })).toMatchObject({
      ok: true,
      skill: { contentHash: `sha256:${'e'.repeat(64)}` },
    });
    expect(loadedSoFar()).toBe(5_545);
    expect(readSoFar()).toBe(5_545);
  });

  it('reads on demand a skill whose placement in instructions was refused', async () => {
    const small = skill('worksmith:planning', 'p'.repeat(400), 'd');
    const { port } = catalogue([small]);
    expect(reserveSkillRunCharacters(request, 10_800).ok).toBe(true);
    const eager = await loadMentionedSkills(port, request, [small.id]);
    expect(eager.refusals).toHaveLength(1);

    expect(await skillRead(port)({ name: small.id })).toMatchObject({ ok: true, skill: small });
    expect(loadedSoFar()).toBe(10_800);
    expect(readSoFar()).toBe(400);
  });

  it('charges a reference file of an already-loaded skill to the on-demand lane', async () => {
    const { port } = catalogue([spreadsheets]);
    const bytes = new TextEncoder().encode('Check the header row first.');
    const readAttachedFile = async () => ({
      status: 'available' as const,
      file: {
        path: 'references/headers.md',
        bytes,
        size: bytes.length,
        sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        folderHash: `sha256:${'b'.repeat(64)}`,
      },
    });
    await loadMentionedSkills(port, request, [spreadsheets.id]);

    const result = await skillRead(Object.assign(port, { readAttachedFile }))({
      name: spreadsheets.id,
      path: 'references/headers.md',
    });

    expect(result).toMatchObject({
      ok: true,
      file: { kind: 'text', text: 'Check the header row first.' },
    });
    expect(loadedSoFar()).toBe(5_545);
    expect(readSoFar()).toBe(bytes.length);
  });
});
