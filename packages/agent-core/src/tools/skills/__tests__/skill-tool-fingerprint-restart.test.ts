import type { ToolSet } from 'ai';
import { describe, expect, it, vi } from 'vitest';

// A resumed run refuses to continue when its tools' fingerprint moved (C-38).
// A schema with a refine is fingerprinted by a per-process identity unless it
// registers a semantic one, so a restart alone would move it. Each "process"
// below is a fresh module graph: the fingerprint module (with its nonce) and
// the tool modules are loaded together, exactly as after a relaunch.

const catalogue = {} as never;
const scope = () => ({ agentId: 'agent-1', inventory: { tools: [], capabilities: [] } });

async function freshProcess() {
  vi.resetModules();
  const { fingerprintTools } = await import('../../../turn-loop/turn-checkpoint.js');
  const { buildSkillReadTools } = await import('../skill-read-tools.js');
  const { buildSkillStageTools } = await import('../skill-stage-tools.js');
  const tools: ToolSet = {
    ...buildSkillReadTools({ catalogue, scope }),
    ...buildSkillStageTools({
      catalogue,
      scope,
      stage: async () => ({ scratchPath: '/scratch/x' }),
    }),
  };
  const perTool = Object.fromEntries(
    await Promise.all(
      Object.entries(tools).map(
        async ([name, definition]) =>
          [name, await fingerprintTools({ [name]: definition })] as const
      )
    )
  );
  return perTool;
}

describe('skills tool fingerprints across a restart', () => {
  it('keeps skill.read and skill.stage fingerprints identical in a new process', async () => {
    const first = await freshProcess();
    const second = await freshProcess();
    expect(Object.keys(first).sort()).toEqual(['skill.read', 'skill.stage']);
    expect(second).toEqual(first);
  });
});
