import { simulateReadableStream, type ToolSet, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createAiSdkStreamWriter } from '../ai-sdk-stream-writer.js';
import type { AgentStreamInput } from '../types.js';

const STOP_REASON = { unified: 'stop' as const, raw: undefined };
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

function baseStreamInput(overrides: Partial<AgentStreamInput> = {}): AgentStreamInput {
  return {
    modelId: 'mock/model',
    instructions: 'Be concise',
    messages: [{ role: 'user', content: 'Hello' }],
    tools: {},
    maxOutputTokens: 128,
    maxSteps: 3,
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

function textStream(text: string, id: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id },
        { type: 'text-delta' as const, id, delta: text },
        { type: 'text-end' as const, id },
        {
          type: 'finish' as const,
          finishReason: STOP_REASON,
          usage: usage(),
        },
      ],
    }),
  };
}

function toolCallStream() {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        {
          type: 'tool-call' as const,
          toolCallId: 'call-1',
          toolName: 'lookup',
          input: '{"query":"acme"}',
        },
        {
          type: 'finish' as const,
          finishReason: TOOL_REASON,
          usage: usage(),
        },
      ],
    }),
  };
}

describe('createAiSdkStreamWriter', () => {
  it('runs a hermetic streamed text turn with native MockLanguageModelV4', async () => {
    const model = new MockLanguageModelV4({ doStream: textStream('Hello from v7', 'text-1') });
    const chunks: unknown[] = [];
    const writer = createAiSdkStreamWriter({
      resolveModel: () => model,
      writeChunk: (chunk) => {
        chunks.push(chunk);
      },
      generateMessageId: () => 'assistant-v7',
    });

    const result = await writer.runAgentStream(baseStreamInput());

    expect(result.finishReason).toBe('stop');
    expect(result.totalUsage).toEqual({ inputTokens: 10, outputTokens: 4 });
    expect(result.uiMessages).toHaveLength(1);
    expect(result.uiMessages[0]).toMatchObject({
      id: 'assistant-v7',
      role: 'assistant',
    });
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'Hello from v7' })
    );
    expect(chunks.length).toBeGreaterThan(0);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it('passes runtime-only identity into the actual tool execute context', async () => {
    const model = new MockLanguageModelV4({
      doStream: [toolCallStream(), textStream('Acme found', 'text-2')],
    });
    let receivedContext: unknown;
    const tools = {
      lookup: tool({
        description: 'Look up a company',
        inputSchema: z.object({ query: z.string() }),
        execute: async ({ query }, options) => {
          receivedContext = options.context;
          return { query, found: true };
        },
      }),
    } satisfies ToolSet;
    const writer = createAiSdkStreamWriter({
      resolveModel: () => model,
      generateMessageId: () => 'assistant-tool-v7',
    });

    const result = await writer.runAgentStream(
      baseStreamInput({
        messages: [{ role: 'user', content: 'Find acme' }],
        tools,
        toolsContext: {
          lookup: {
            agentId: 'agent-1',
            userId: 'user-1',
            conversationId: 'conversation-1',
            taskId: 'task-1',
          },
        },
      })
    );

    expect(receivedContext).toEqual({
      agentId: 'agent-1',
      userId: 'user-1',
      conversationId: 'conversation-1',
      taskId: 'task-1',
    });
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]?.toolResults).toHaveLength(1);
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'Acme found' })
    );
    expect(model.doStreamCalls).toHaveLength(2);
  });

  it('rejects a provider failure after partial streamed output', async () => {
    const providerError = new Error('provider exploded');
    const model = new MockLanguageModelV4({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start' as const, warnings: [] },
            { type: 'text-start' as const, id: 'partial-text' },
            { type: 'text-delta' as const, id: 'partial-text', delta: 'partial' },
            { type: 'error' as const, error: providerError },
          ],
        }),
      },
    });
    const writer = createAiSdkStreamWriter({
      resolveModel: () => model,
      generateMessageId: () => 'assistant-partial',
    });

    await expect(writer.runAgentStream(baseStreamInput())).rejects.toThrow('provider exploded');
  });

  it('aborts an in-flight model stream', async () => {
    const controller = new AbortController();
    let providerSignal: AbortSignal | undefined;
    let streamStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      streamStarted = resolve;
    });
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        providerSignal = options.abortSignal;
        return {
          stream: new ReadableStream({
            start(streamController) {
              streamStarted?.();
              options.abortSignal?.addEventListener(
                'abort',
                () => streamController.error(options.abortSignal?.reason),
                { once: true }
              );
            },
          }),
        };
      },
    });
    const writer = createAiSdkStreamWriter({ resolveModel: () => model });

    const pending = writer.runAgentStream(baseStreamInput({ abortSignal: controller.signal }));
    await started;
    controller.abort(new Error('cancel model'));

    await expect(pending).rejects.toThrow('cancel model');
    expect(providerSignal).toBe(controller.signal);
  });

  it('aborts an in-flight tool execution before its side effect completes', async () => {
    const controller = new AbortController();
    const model = new MockLanguageModelV4({
      doStream: [toolCallStream(), textStream('should not be needed', 'text-3')],
    });
    let toolSignal: AbortSignal | undefined;
    let toolStarted: (() => void) | undefined;
    let sideEffectCompleted = false;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const tools = {
      lookup: tool({
        description: 'Look up a company',
        inputSchema: z.object({ query: z.string() }),
        execute: async (_input, options) => {
          toolSignal = options.abortSignal;
          toolStarted?.();
          return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              sideEffectCompleted = true;
              resolve({ found: true });
            }, 10_000);
            options.abortSignal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(options.abortSignal?.reason);
              },
              { once: true }
            );
          });
        },
      }),
    } satisfies ToolSet;
    const writer = createAiSdkStreamWriter({ resolveModel: () => model });

    const pending = writer.runAgentStream(
      baseStreamInput({
        tools,
        toolsContext: {
          lookup: {
            agentId: 'agent-1',
            userId: 'user-1',
            conversationId: 'conversation-1',
            taskId: 'task-1',
          },
        },
        abortSignal: controller.signal,
      })
    );
    await started;
    controller.abort(new Error('cancel tool'));
    await pending.catch(() => undefined);

    expect(toolSignal?.aborted).toBe(true);
    expect(sideEffectCompleted).toBe(false);
  });
});
