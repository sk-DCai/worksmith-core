import { describe, expect, it, vi } from 'vitest';

import { createDefaultPromptBuilder } from '../default-prompt-builder.js';
import { prepareAgentTurn } from '../turn-preparation.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
// A durable-write receipt reporting that this write masked nothing.
const NO_REDACTION_RECEIPT = { redaction: { applied: false, patterns: [] } } as const;

function turn(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'hello',
    hasAttachments: false,
    modelId: MODEL_ID,
    taskId: 'task-1',
    agentRunId: 'run-1',
    ...overrides,
  };
}

function ports(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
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
    memoryWrite: { upsert: async () => ({ ok: true, value: NO_REDACTION_RECEIPT }) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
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
    ...overrides,
  } as unknown as RunAgentTurnPorts;
}

function prepare(input: { readonly turn?: RunAgentTurnInput; readonly ports?: RunAgentTurnPorts }) {
  return prepareAgentTurn({
    turn: input.turn ?? turn(),
    ports: input.ports ?? ports(),
    digestLimit: 5,
    runId: 'run-1',
    now: () => 0,
  });
}

describe('prepareAgentTurn history scope', () => {
  it('addresses the history port with the turn task and the in-flight run', async () => {
    const loadHistory = vi.fn(async () => []);
    const result = await prepare({
      ports: ports({
        history: { loadHistory, loadInboundAttachments: async () => [] },
      }),
    });

    expect(result.ok).toBe(true);
    expect(loadHistory).toHaveBeenCalledWith({
      conversationId: 'conv-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      agentRunId: 'run-1',
    });
  });

  it('places loaded history before the current user message', async () => {
    const result = await prepare({
      ports: ports({
        history: {
          loadHistory: async () => [
            { role: 'user', content: 'first question' },
            { role: 'assistant', content: 'first answer' },
          ],
          loadInboundAttachments: async () => [],
        },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.history).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
    ]);
  });
});

describe('prepareAgentTurn agent persona', () => {
  it('renders the agent persona into the built instructions', async () => {
    const result = await prepare({
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async () => ({
            agentId: 'agent-1',
            persona: 'You are a design partner who always answers in haiku.',
          }),
        },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.instructions).toContain(
      'You are a design partner who always answers in haiku.'
    );
  });

  it('builds instructions without a persona section when the agent has none', async () => {
    const withoutPersona = await prepare({
      ports: ports({ agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) } }),
    });
    const blankPersona = await prepare({
      ports: ports({
        agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1', persona: '   ' }) },
      }),
    });

    if (!withoutPersona.ok || !blankPersona.ok) throw new Error('preparation failed');
    expect(withoutPersona.value.instructions.length).toBeGreaterThan(0);
    expect(withoutPersona.value.instructions).toEqual(blankPersona.value.instructions);
    expect(withoutPersona.value.instructions).not.toContain('configured this agent');
  });

  it('still prepares the turn when the agent port throws', async () => {
    const result = await prepare({
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async () => {
            throw new Error('agent store is down');
          },
        },
      }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.modelId).toBe(MODEL_ID);
  });

  it('keeps the model hint refusal when no model is pinned and the agent has no default', async () => {
    const result = await prepare({
      turn: turn({ modelId: undefined }),
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async () => {
            throw new Error('agent store is down');
          },
        },
      }),
    });

    expect(result).toEqual({ ok: false, error: expect.objectContaining({ kind: 'validation' }) });
  });
});

describe('default prompt builder persona fragment', () => {
  const build = (agentPersona: string | null) =>
    createDefaultPromptBuilder().build({
      agentId: 'agent-1',
      conversationId: 'conv-1',
      userPrompt: 'hi',
      digestSnippets: [],
      designSystem: null,
      skillContextSection: null,
      agentPersona,
    });

  it('includes the persona text', () => {
    expect(build('Always reply in French.')).toContain('Always reply in French.');
  });

  it('bounds an oversized persona', () => {
    const prompt = build('x'.repeat(10_000));
    expect(prompt).toContain('x'.repeat(2_000));
    expect(prompt).not.toContain('x'.repeat(2_001));
  });

  it('omits the section entirely for a null persona', () => {
    expect(build(null)).not.toContain('configured this agent');
  });
});
