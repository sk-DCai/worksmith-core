import { describe, expect, it, vi } from 'vitest';

import { prepareAgentTurn } from '../turn-preparation.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';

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
    memoryWrite: { upsert: async () => ({ ok: true, value: undefined }) },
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
