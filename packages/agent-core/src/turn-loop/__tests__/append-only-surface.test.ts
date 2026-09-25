// L2-4: within a task, the model surface only grows at the end.
//
// Driven through the real `runAgentTurn`. The history is past BOTH of the old
// per-step cut's triggers (60 000 estimated tokens and 400 messages), and every
// step must still see the one before it byte for byte, followed only by what
// that step added. Nothing is pruned, cut or summarized on the way.

import type { ModelMessage, UIMessage } from 'ai';
import { tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ok } from '../../shared/result.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { ModelStepInput, ModelStepResult, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'claude-sonnet-4-5';
const STEPS = 6;
/** A big tool result, re-sent on every later step: the old pruner would have cut it. */
const BIG_OUTPUT = 'row '.repeat(6_000);

/** 450 messages and roughly 90 000 estimated tokens. */
const HISTORY: readonly ModelMessage[] = Array.from({ length: 450 }, (_unused, index) => ({
  role: index % 2 === 0 ? 'user' : 'assistant',
  content: `turn ${index}: ${'context '.repeat(100)}`,
})) as ModelMessage[];

function toolStep(input: ModelStepInput): ModelStepResult {
  const id = `call-${input.stepIndex}`;
  return {
    uiMessages: [{ id: `asst-${id}`, role: 'assistant', parts: [] } as UIMessage],
    responseMessages: [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: id, toolName: 'lookup', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: id,
            toolName: 'lookup',
            output: { type: 'text', value: BIG_OUTPUT },
          },
        ],
      },
    ] as ModelMessage[],
    step: {
      text: '',
      toolCalls: [{ toolCallId: id, toolName: 'lookup' }],
      toolResults: [{ toolCallId: id, output: BIG_OUTPUT }],
    },
    finishReason: 'tool-calls',
  };
}

function finalStep(): ModelStepResult {
  return {
    uiMessages: [
      { id: 'asst-final', role: 'assistant', parts: [{ type: 'text', text: 'done' }] } as UIMessage,
    ],
    responseMessages: [{ role: 'assistant', content: 'done' }],
    step: { toolCalls: [], toolResults: [] },
    finishReason: 'stop',
  };
}

function ports(seen: ModelStepInput[]): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => HISTORY, loadInboundAttachments: async () => [] },
    toolRegistry: {
      buildTools: async () => ({
        lookup: tool({
          description: 'look something up',
          inputSchema: z.object({}).strict(),
          execute: async () => BIG_OUTPUT,
        }),
      }),
    },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: {
      runModelStep: async (input) => {
        seen.push(input);
        return input.stepIndex < STEPS - 1 ? toolStep(input) : finalStep();
      },
    },
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'anthropic',
        modelId,
        keyReference: 'keychain:provider:test',
        options: {},
      }),
    },
    turnDurability: createInMemoryTurnDurability(),
    toolLifecycle: createInMemoryToolLifecycle(),
    runtimeMetadata: { getRunId: () => 'run-1' },
    modelRouting: {
      defaultModelByTask: {
        chat: MODEL_ID,
        plan: MODEL_ID,
        summary: MODEL_ID,
        tool_assist: MODEL_ID,
      },
      candidateModelIds: [],
      capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
    },
    cancellation: {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    memoryRead: { recallDigest: async () => [], search: async () => [] },
    memoryWrite: { upsert: async () => ok({ redaction: { applied: false, patterns: [] } }) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: { loadDesignSystem: async () => null },
    costMeter: { recordModelUsage: async () => {} },
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    historySummarizer: { summarize: async () => 'SUMMARY THAT MUST NOT APPEAR' },
  };
}

describe('the step surface is append-only (L2-4)', () => {
  it('has no per-step cut: each step is the previous step plus what it added', async () => {
    const seen: ModelStepInput[] = [];
    const result = await runAgentTurn(
      {
        agentId: 'agent-1',
        conversationId: 'conv-1',
        inputMessageId: 'msg-in-1',
        prompt: 'Go',
        hasAttachments: false,
        modelId: MODEL_ID,
        agentRunId: 'run-1',
      },
      ports(seen)
    );
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(STEPS);
    expect(seen[0]?.messages).toHaveLength(HISTORY.length + 1);
    for (let index = 1; index < seen.length; index += 1) {
      const before = seen[index - 1]?.messages ?? [];
      const after = seen[index]?.messages ?? [];
      // Exactly the two messages the previous step produced were appended.
      expect(after).toHaveLength(before.length + 2);
      expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
    }
    expect(JSON.stringify(seen.at(-1)?.messages)).not.toContain('SUMMARY THAT MUST NOT APPEAR');
  });
});
