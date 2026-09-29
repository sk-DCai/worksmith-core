import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { SkillContextProvider } from '../../../turn-loop/skill-context-port.js';
import { loadMentionedSkills } from '../../../turn-loop/skill-mentions.js';
import type { SkillCataloguePort } from '../catalogue-port.js';
import { SKILL_READ_TOOL_NAME } from '../permission-keys.js';
import { buildSkillReadTools } from '../skill-read-tools.js';
import { releaseSkillRunBudget } from '../skill-run-budget.js';

// SKILL-BUDGET-1 (CL-828): the invoices pack could not read its own
// references/ledger-schema.md after its body, because body and file shared the
// 11,000-character instructions bound. Sizes are the measured invoices pack.
const runId = 'runtime-skill-read-budget-test';
const agentId = 'agent-1';
const inventory = { tools: [], capabilities: [] };
afterEach(() => releaseSkillRunBudget(runId));

const skill = (id: string, chars: number, hash: string) => ({
  id,
  version: '1.0.0',
  contentHash: `sha256:${hash.repeat(64)}`,
  body: `# ${id}\n${'b'.repeat(chars - id.length - 3)}`,
});
const invoices = skill('worksmith:invoices', 5_778, 'a');
const spreadsheets = skill('worksmith:spreadsheets', 5_545, 'c');

function world(files: Readonly<Record<string, number>>) {
  const bodies = [invoices, spreadsheets];
  const port: SkillCataloguePort & SkillContextProvider = {
    loadAvailableSkillsContext: async () => null,
    listAttached: async () => [],
    readAttached: async ({ name }) => {
      const found = bodies.find((candidate) => candidate.id === name);
      return found ? { status: 'available', skill: found } : { status: 'unavailable' };
    },
    readAttachedSkill: async ({ name }) => port.readAttached({ runId, agentId, name, inventory }),
    readAttachedFile: async ({ path }) => {
      const chars = files[path];
      if (chars === undefined) return { status: 'unavailable' };
      const bytes = new TextEncoder().encode('r'.repeat(chars));
      return {
        status: 'available',
        file: {
          path,
          bytes,
          size: bytes.byteLength,
          sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          folderHash: `sha256:${'f'.repeat(64)}`,
        },
      };
    },
  };
  const tool = buildSkillReadTools({
    catalogue: port,
    scope: () => ({ runId, agentId, inventory }),
  })[SKILL_READ_TOOL_NAME];
  const read = async (input: { readonly name: string; readonly path?: string }) => {
    if (tool?.execute === undefined) throw new Error('Missing skill.read');
    return tool.execute(input, { toolCallId: 'call-1', messages: [], context: {} });
  };
  return { port, read };
}

describe('skill.read budget: a skill can always read its own references', () => {
  it('reads the invoices body and both its references in one run', async () => {
    const { read } = world({
      'references/ledger-schema.md': 5_859,
      'references/reading-invoices.md': 5_296,
    });
    expect(await read({ name: invoices.id })).toMatchObject({ ok: true, skill: invoices });
    expect(await read({ name: invoices.id, path: 'references/ledger-schema.md' })).toMatchObject({
      ok: true,
      file: { kind: 'text', size: 5_859 },
    });
    expect(await read({ name: invoices.id, path: 'references/reading-invoices.md' })).toMatchObject(
      { ok: true, file: { kind: 'text', size: 5_296 } }
    );
    // A ledger-sheet job may also want the spreadsheets skill in the same run.
    expect(await read({ name: spreadsheets.id })).toMatchObject({ ok: true });
  });

  it('refuses one file over the per-read limit, names it and says what to do next', async () => {
    const { read } = world({
      'scripts/write_ledger.py': 27_257,
      'references/ledger-schema.md': 5_859,
    });
    expect(await read({ name: invoices.id, path: 'scripts/write_ledger.py' })).toEqual({
      ok: false,
      refused: 'over-budget',
      skill: invoices.id,
      path: 'scripts/write_ledger.py',
      size: 27_257,
      reason: 'The verified file is larger than one skill read may return.',
      budget: 14_000,
      loadedThisTurn: 0,
      message:
        'scripts/write_ledger.py is 27,257 characters, over the 14,000-character limit for one read. If it is a script, stage it with skill.stage and run it; otherwise carry on with what you have already read.',
    });
    // Nothing was charged: the next reference still reads.
    expect(await read({ name: invoices.id, path: 'references/ledger-schema.md' })).toMatchObject({
      ok: true,
    });
  });

  it('refuses a read past the run bound with a plain next step', async () => {
    const { read } = world({ 'references/big.md': 13_000 });
    for (let index = 0; index < 4; index += 1)
      expect(await read({ name: invoices.id, path: 'references/big.md' })).toMatchObject({
        ok: true,
      });
    expect(await read({ name: invoices.id })).toMatchObject({ ok: true });
    // 52,000 + 5,778 read so far; another 13,000 would pass 64,000.
    expect(await read({ name: invoices.id, path: 'references/big.md' })).toEqual({
      ok: false,
      refused: 'over-budget',
      skill: invoices.id,
      path: 'references/big.md',
      size: 13_000,
      reason: 'The verified file exceeds the remaining skill text budget for this run.',
      budget: 64_000,
      loadedThisTurn: 57_778,
      message:
        'This run has already read 57,778 of 64,000 characters of skill text. Use what is already loaded; do not retry this read in this run.',
    });
  });

  it('keeps the 11,000-character bound on what is placed in instructions', async () => {
    const { port, read } = world({
      'references/ledger-schema.md': 5_859,
      'references/reading-invoices.md': 5_296,
    });
    const request = { runId, agentId, conversationId: 'conversation-1', inventory };
    // Heavy on-demand reading leaves the instructions bound untouched...
    await read({ name: invoices.id, path: 'references/ledger-schema.md' });
    await read({ name: invoices.id, path: 'references/reading-invoices.md' });
    const placed = await loadMentionedSkills(port, request, [invoices.id]);
    expect(placed.refusals).toEqual([]);
    // ...and a second body that would pass 11,000 placed is still refused.
    const second = await loadMentionedSkills(port, request, [spreadsheets.id]);
    expect(second.refusals).toEqual([
      `Skill ${spreadsheets.id} was NOT loaded: the remaining skill text budget for this run is too small.`,
    ]);
  });
});
