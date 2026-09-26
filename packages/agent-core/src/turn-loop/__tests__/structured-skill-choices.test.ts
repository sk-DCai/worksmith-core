import {
  SKILL_FRAGMENT_ID_MAX,
  SKILL_REFUSAL_FRAGMENT_PREFIX,
  usageFragmentsSchema,
} from '@worksmith/protocol';
import { describe, expect, it, vi } from 'vitest';
import { prepareAgentTurn } from '../turn-preparation.js';
import { RunAgentTurnInputSchema, type RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const PLANNING = 'worksmith:planning';
const DOCUMENTS = 'worksmith:documents';
const entries = [
  { name: PLANNING, description: 'Planning help' },
  { name: DOCUMENTS, description: 'Document help' },
];

const turn = (skillIds?: readonly string[]) => ({
  agentId: 'agent-1',
  conversationId: 'conv-1',
  inputMessageId: 'input-1',
  prompt: '/planning Work on the brief.',
  hasAttachments: false,
  modelId: MODEL_ID,
  taskId: 'task-1',
  agentRunId: 'run-1',
  ...(skillIds === undefined ? {} : { skillIds: [...skillIds] }),
});

function ports(read: ReturnType<typeof vi.fn>): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
    modelRouting: {
      defaultModelByTask: {
        chat: MODEL_ID,
        plan: MODEL_ID,
        summary: MODEL_ID,
        tool_assist: MODEL_ID,
      },
      candidateModelIds: [MODEL_ID],
      capabilitiesByModelId: { [MODEL_ID]: { image: false, file: false, audio: false } },
    },
    memoryRead: { recallDigest: async () => [], search: async () => [] },
    memoryWrite: { upsert: async () => ({ ok: true, value: null }) },
    skillContext: {
      loadAvailableSkillsContext: async () => ({ kind: 'attached-skill-index', entries }),
      readAttachedSkill: read,
    },
    agent: {
      loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1', displayName: 'Atlas' }),
    },
    designSystem: { loadDesignSystem: async () => null },
    cancellation: {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    toolLifecycle: {
      beforeExecute: async () => ({ kind: 'execute' as const }),
      afterExecute: async () => undefined,
      onError: async () => 'failed' as const,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as RunAgentTurnPorts;
}

async function prepare(skillIds?: readonly string[], unavailable: readonly string[] = []) {
  const read = vi.fn(async ({ name }: { readonly name: string }) =>
    unavailable.includes(name)
      ? ({ status: 'unavailable' } as const)
      : ({
          status: 'available',
          skill: {
            id: name,
            version: '1.0.0',
            contentHash: `sha256:${'a'.repeat(64)}`,
            body: `${name} instructions`,
          },
        } as const)
  );
  const result = await prepareAgentTurn({
    turn: turn(skillIds),
    ports: ports(read),
    digestLimit: 5,
    runId: 'run-1',
    now: () => Date.parse('2026-09-25T12:00:00Z'),
  });
  if (!result.ok) throw new Error(`preparation failed: ${result.error.kind}`);
  return { read, prepared: result.value };
}

describe('authoritative structured skill choices', () => {
  it('validates full IDs while preserving an explicit empty array', () => {
    expect(RunAgentTurnInputSchema.parse(turn([])).skillIds).toEqual([]);
    expect(RunAgentTurnInputSchema.safeParse(turn(['planning'])).success).toBe(false);
  });

  it('keeps typed slash mentions for an absent selection', async () => {
    const { read, prepared } = await prepare();
    expect(read.mock.calls.map(([input]) => input.name)).toEqual([PLANNING]);
    expect(
      prepared.instructionFragments.some(({ name }) => name === `volatile:skill:${PLANNING}`)
    ).toBe(true);
  });

  it('suppresses a stray typed slash mention when selection is present but empty', async () => {
    const { read, prepared } = await prepare([]);
    expect(read).not.toHaveBeenCalled();
    expect(
      prepared.instructionFragments.some(({ name }) => name.startsWith('volatile:skill:'))
    ).toBe(false);
  });

  it('loads only the selected full ID even when the text names another skill', async () => {
    const { read, prepared } = await prepare([DOCUMENTS]);
    expect(read.mock.calls.map(([input]) => input.name)).toEqual([DOCUMENTS]);
    expect(
      prepared.instructionFragments.some(({ name }) => name === `volatile:skill:${DOCUMENTS}`)
    ).toBe(true);
    expect(
      prepared.instructionFragments.some(({ name }) => name === `volatile:skill:${PLANNING}`)
    ).toBe(false);
  });

  it('records unavailable selected IDs in volatile refusal fragments while the turn starts', async () => {
    const unavailable = ['pack:detached-skill', 'pack:disabled-skill', 'pack:removed-skill'];
    const { read, prepared } = await prepare(unavailable, unavailable);
    expect(read.mock.calls.map(([input]) => input.name)).toEqual(unavailable);
    for (const id of unavailable) {
      expect(
        prepared.instructionFragments.some(({ name }) => name === `volatile:skill-refused:${id}`)
      ).toBe(true);
    }
  });

  it('records the longest accepted unattached ID in a valid usage observation shape', async () => {
    const id = `pack:${'a'.repeat(SKILL_FRAGMENT_ID_MAX - 'pack:'.length)}`;
    expect(id).toHaveLength(97);
    expect(RunAgentTurnInputSchema.safeParse(turn([id])).success).toBe(true);
    const { read, prepared } = await prepare([id], [id]);
    expect(read.mock.calls.map(([input]) => input.name)).toEqual([id]);
    expect(
      prepared.instructionFragments.some(
        ({ name }) => name === `${SKILL_REFUSAL_FRAGMENT_PREFIX}${id}`
      )
    ).toBe(true);
    expect(usageFragmentsSchema.safeParse(prepared.instructionFragments).success).toBe(true);
  });
});
