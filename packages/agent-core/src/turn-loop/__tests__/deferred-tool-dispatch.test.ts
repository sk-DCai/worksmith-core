import { type ModelMessage, simulateReadableStream, tool, type UIMessageChunk } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { checkToolDispatch, ToolDispatchDeferredError } from '../../tools/dispatch-deferral.js';
import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { wrapToolsWithToolFinishCallback } from '../tool-evidence-runtime.js';
import type { ModelStepInput } from '../types.js';

const TOOL_REASON = { unified: 'tool-calls' as const, raw: undefined };
function usage(inputTokens = 10, outputTokens = 4) {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTokens,
      text: outputTokens,
      reasoning: undefined,
    },
  };
}

function baseStepInput(overrides: Partial<ModelStepInput> = {}): ModelStepInput {
  return {
    runId: 'run-1',
    generation: 0,
    stepIndex: 0,
    attemptId: 'attempt-1',
    provider: {
      providerId: 'openai',
      modelId: 'mock/model',
      keyReference: 'keychain:provider:mock',
      options: {},
    },
    instructions: 'Be concise',
    messages: [{ role: 'user', content: 'Hello' }],
    tools: {},
    maxOutputTokens: 128,
    activeTools: [],
    runtimeContext: {
      agentId: 'agent-1',
      userId: 'user-1',
      conversationId: 'conversation-1',
      taskId: 'task-1',
    },
    toolsContext: {},
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

function toolCallStream() {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        {
          type: 'tool-call' as const,
          toolCallId: 'call-one',
          toolName: 'lookup',
          input: JSON.stringify({ query: 'cafe bookings' }),
        },
        { type: 'finish' as const, finishReason: TOOL_REASON, usage: usage() },
      ],
    }),
  };
}
it.each([
  'approval',
  'credit',
] as const)('keeps an unsent %s tool call pending and replays it exactly once', async (kind) => {
  let waiting = true;
  const send = vi.fn(async () => ({ found: true }));
  const lifecycle = createInMemoryToolLifecycle();
  const chunks: UIMessageChunk[] = [];
  const tools = wrapToolsWithToolFinishCallback(
    {
      lookup: tool({
        description: 'Look up cafe bookings',
        inputSchema: z.object({ query: z.string() }),
        execute: async (_input, options) => {
          checkToolDispatch(options);
          if (waiting && kind === 'credit') throw new ToolDispatchDeferredError({ kind: 'credit' });
          return send();
        },
      }),
    },
    undefined,
    Date.now,
    undefined,
    {
      runId: 'run-1',
      port: {
        ...lifecycle,
        beforeDispatch: () =>
          waiting && kind === 'approval'
            ? { kind: 'interrupted', reason: 'approval:late-approval' }
            : { kind: 'execute' },
      },
      cancellation: {
        abortSignal: new AbortController().signal,
        isCancelled: async () => false,
        getReason: async () => null,
      },
    }
  );
  const model = new MockLanguageModelV4({ doStream: toolCallStream() });
  const runner = createAiSdkModelStepRunner({
    resolveModel: () => model,
    publishChunk: (chunk) => {
      chunks.push(chunk);
    },
  });
  const input = baseStepInput({
    tools,
    activeTools: ['lookup'],
    toolsContext: { lookup: baseStepInput().runtimeContext },
  });
  const first = await runner.runModelStep(input);
  expect(send).not.toHaveBeenCalled();
  expect(first.step.toolResults ?? []).toHaveLength(0);
  expect(chunks.some((chunk) => chunk.type === 'tool-output-error')).toBe(false);
  if (kind === 'approval')
    expect(first.suspension).toMatchObject({
      kind: 'approval',
      toolCallId: 'call-one',
      approvalId: 'late-approval',
    });
  else expect(first.waitingForCredit).toBe(true);
  const response: ModelMessage[] =
    kind === 'approval'
      ? [
          {
            role: 'tool',
            content: [
              { type: 'tool-approval-response', approvalId: 'late-approval', approved: true },
            ],
          },
        ]
      : [];
  waiting = false;
  const resumed = await runner.runModelStep({
    ...input,
    stepIndex: 1,
    attemptId: 'attempt-2',
    messages: [...input.messages, ...first.responseMessages, ...response],
    resumeUiMessage: first.privateUiMessage,
    priorSteps: [first.step],
  });
  expect(send).toHaveBeenCalledOnce();
  expect(resumed.approvalReplay).toBe(true);
  expect(model.doStreamCalls).toHaveLength(1);
  expect(resumed.step.toolResults).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        toolCallId: 'call-one',
        output: { type: 'json', value: { found: true } },
      }),
    ])
  );
  expect(lifecycle.operations.filter((operation) => operation.phase === 'after')).toHaveLength(1);
});
