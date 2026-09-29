import {
  createSafeToolError,
  PUBLIC_ERROR_DEFINITIONS,
  uiMessageChunkSequenceSchema,
} from '@worksmith/protocol';
import {
  type ModelMessage,
  simulateReadableStream,
  type ToolSet,
  tool,
  type UIMessageChunk,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { codeRunInputSchema } from '../../tools/code/code-tools.js';
import {
  createAiSdkModelStepRunner,
  SAFE_UI_CHUNK_ERROR_TEXT,
} from '../ai-sdk-model-step-runner.js';
import { createSettledDenialReplayFilter } from '../approval-resume-chunks.js';
import { canonicalSha256Hex } from '../canonical-hash.js';
import {
  AmbiguousToolEffectError,
  createInMemoryToolLifecycle,
  ToolLifecycleFailureError,
} from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { ModelDispatchError, ModelStreamStallError } from '../model-dispatch-error.js';
import { runAgentTurn } from '../run-agent-turn.js';
import { wrapToolsWithToolFinishCallback } from '../tool-evidence-runtime.js';
import { toolOperationId } from '../tool-operation-identity.js';
import { approvalResumeUiMessage, resumeApprovalIfResolved } from '../turn-approval-resume.js';
import { buildCheckpoint } from '../turn-checkpoint.js';
import type { ModelStepInput, RunAgentTurnPorts, ToolLifecyclePort } from '../types.js';

const MODEL_ID = 'mock/model';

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

/** The in-memory turn ports, for the few cases that assert a whole run's terminal. */
function turnPorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: { runModelStep: async () => Promise.reject(new Error('unused')) },
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'openai',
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
      candidateModelIds: [MODEL_ID],
      capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
    },
    cancellation: NO_CANCELLATION,
    memoryRead: { recallDigest: async () => [], search: async () => [] },
    memoryWrite: { upsert: async () => ok({ redaction: { applied: false, patterns: [] } }) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: { loadDesignSystem: async () => null },
    costMeter: createInMemoryCostMeter(),
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'test' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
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

const NO_CANCELLATION = {
  abortSignal: new AbortController().signal,
  isCancelled: async () => false,
  getReason: async () => null,
};

function lifecycleTools(
  execute: () => unknown,
  port: ToolLifecyclePort = createInMemoryToolLifecycle()
): ToolSet {
  return wrapToolsWithToolFinishCallback(
    {
      lookup: tool({
        description: 'Look up a company',
        inputSchema: z.object({ query: z.string() }),
        execute,
      }),
    },
    undefined,
    () => 1,
    undefined,
    { runId: 'run-1', port, cancellation: NO_CANCELLATION }
  );
}

/**
 * A generation that keeps producing text for `deltas * gapMs` before finishing
 * — the shape of a genuinely long answer. Every gap is shorter than the stall
 * window; the total run time is many times longer than it.
 */
function pacedTextStream(input: {
  readonly deltas: number;
  readonly gapMs: number;
  readonly id?: string;
  readonly goSilentAfter?: number;
}) {
  const id = input.id ?? 'paced-text';
  return async () => ({
    stream: new ReadableStream({
      async start(controller) {
        controller.enqueue({ type: 'stream-start' as const, warnings: [] });
        controller.enqueue({ type: 'text-start' as const, id });
        const emitted = input.goSilentAfter ?? input.deltas;
        for (let index = 0; index < emitted; index += 1) {
          await new Promise((resolve) => setTimeout(resolve, input.gapMs));
          controller.enqueue({ type: 'text-delta' as const, id, delta: `${index} ` });
        }
        if (input.goSilentAfter !== undefined) return; // dead connection mid-answer
        controller.enqueue({ type: 'text-end' as const, id });
        controller.enqueue({
          type: 'finish' as const,
          finishReason: STOP_REASON,
          usage: usage(),
        });
        controller.close();
      },
    }),
  });
}

/** A provider stream that emits partial text and then never closes. */
function stalledStream() {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: 'stream-start' as const, warnings: [] });
        controller.enqueue({ type: 'text-start' as const, id: 'text-1' });
        controller.enqueue({ type: 'text-delta' as const, id: 'text-1', delta: 'partial' });
        // Dead connection: no further chunks, no close.
      },
    }),
  };
}

describe('createAiSdkModelStepRunner', () => {
  it('aborts a silent provider stream via the stall watchdog instead of waiting forever', async () => {
    let providerSignal: AbortSignal | undefined;
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        providerSignal = options.abortSignal;
        return stalledStream();
      },
    });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      stallTimeoutMs: 150,
    });

    const rejected = runner.runModelStep(baseStepInput({ persistChunk: async () => {} }));
    await expect(rejected).rejects.toBeInstanceOf(ModelDispatchError);
    await expect(rejected).rejects.toBeInstanceOf(ModelStreamStallError);
    await expect(rejected).rejects.toThrow('no data for 150ms');
    await expect(rejected).rejects.toMatchObject({ certainty: 'unknown' });
    expect(providerSignal?.aborted).toBe(true);
  });

  it('never fires the stall watchdog on a healthy stream that finishes in time', async () => {
    const model = new MockLanguageModelV4({ doStream: textStream('Quick reply', 'text-1') });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      stallTimeoutMs: 5_000,
    });

    const result = await runner.runModelStep(baseStepInput({ persistChunk: async () => {} }));
    expect(result.finishReason).toBe('stop');
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'Quick reply' })
    );
  });

  // The watchdog must key on SILENCE, never on elapsed time. A long answer that
  // keeps streaming outlives its stall window many times over and must survive.
  it('never kills a long generation that keeps producing chunks past the stall window', async () => {
    let providerSignal: AbortSignal | undefined;
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        providerSignal = options.abortSignal;
        return await pacedTextStream({ deltas: 20, gapMs: 15 })();
      },
    });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      // Total generation is ~300ms — six times this window — but no single gap
      // reaches it, so the re-arm on every chunk keeps the attempt alive.
      stallTimeoutMs: 50,
      firstChunkTimeoutMs: 50,
    });

    const result = await runner.runModelStep(baseStepInput({ persistChunk: async () => {} }));

    expect(result.finishReason).toBe('stop');
    expect(providerSignal?.aborted).toBe(false);
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: expect.stringContaining('19') })
    );
  });

  it('still trips the watchdog when a long active generation goes silent mid-answer', async () => {
    const model = new MockLanguageModelV4({
      doStream: pacedTextStream({ deltas: 20, gapMs: 15, goSilentAfter: 8 }),
    });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      stallTimeoutMs: 60,
      firstChunkTimeoutMs: 60,
    });

    const rejected = runner.runModelStep(baseStepInput({ persistChunk: async () => {} }));
    await expect(rejected).rejects.toBeInstanceOf(ModelStreamStallError);
    await expect(rejected).rejects.toThrow('no data for 60ms');
  });

  // A frontier model at high effort can think for minutes before the first
  // token, with reasoning summaries off by default — so the pre-first-chunk
  // window is separate from, and much longer than, the between-chunk window.
  //
  // The provider is silent for the WHOLE thinking phase, which is the only
  // shape that can tell the two windows apart: the AI SDK enqueues `{type:
  // 'start'}` in the UI stream's own `start()`, before the provider request
  // even resolves, so a watchdog that treats any chunk as model output spends
  // the long allowance at t≈0 and runs the entire pre-first-token phase on the
  // short one (STREAMING-FEEL §7 — stall detection keys on SILENCE).
  it('survives a long silent pre-first-token phase on the first-chunk window', async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return textStream('worth the wait', 'text-1');
      },
    });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      // 300ms of thinking is twelve times the between-chunk window and a
      // fraction of the pre-first-chunk one.
      stallTimeoutMs: 25,
      firstChunkTimeoutMs: 10_000,
    });

    const result = await runner.runModelStep(baseStepInput({ persistChunk: async () => {} }));

    expect(result.finishReason).toBe('stop');
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'worth the wait' })
    );
  });

  it('falls back to the short stall window once model content is flowing', async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return await pacedTextStream({ deltas: 3, gapMs: 5, goSilentAfter: 1 })();
      },
    });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      stallTimeoutMs: 25,
      firstChunkTimeoutMs: 5_000,
    });

    const startedAt = Date.now();
    const rejected = runner.runModelStep(baseStepInput({ persistChunk: async () => {} }));
    // Failure names the 25ms between-chunk window, proving the long allowance
    // was spent once on the pre-first-chunk phase and never re-applied…
    await expect(rejected).rejects.toThrow('no data for 25ms');
    // …and the attempt outlived that short window while the provider was still
    // thinking, which is what the long allowance is FOR.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
  });

  it('pauses the stall watchdog while a legitimate slow tool executes', async () => {
    let providerSignal: AbortSignal | undefined;
    let toolFinished = false;
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        providerSignal = options.abortSignal;
        return toolCallStream();
      },
    });
    const tools = {
      lookup: tool({
        description: 'Slow lookup',
        inputSchema: z.object({ query: z.string() }),
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          toolFinished = true;
          return { found: true };
        },
      }),
    } satisfies ToolSet;
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      stallTimeoutMs: 10,
    });

    const result = await runner.runModelStep(
      baseStepInput({
        tools,
        activeTools: ['lookup'],
        toolsContext: { lookup: baseStepInput().runtimeContext },
      })
    );

    expect(result.finishReason).toBe('tool-calls');
    expect(toolFinished).toBe(true);
    expect(providerSignal?.aborted).toBe(false);
  });

  it('runs a hermetic streamed text turn with native MockLanguageModelV4', async () => {
    const model = new MockLanguageModelV4({ doStream: textStream('Hello from v7', 'text-1') });
    const chunks: unknown[] = [];
    const chunkOrder: string[] = [];
    const runner = createAiSdkModelStepRunner({
      resolveModel: ({ descriptor }) => {
        expect(descriptor.keyReference).toBe('keychain:provider:mock');
        return model;
      },
      publishChunk: (chunk) => {
        chunkOrder.push('publish');
        chunks.push(chunk);
      },
      generateMessageId: () => 'assistant-v7',
    });

    const result = await runner.runModelStep(
      baseStepInput({
        persistChunk: async () => {
          chunkOrder.push('persist');
        },
      })
    );

    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 4 });
    expect(result.uiMessages).toHaveLength(1);
    expect(result.uiMessages[0]).toMatchObject({
      id: 'assistant-v7',
      role: 'assistant',
    });
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'Hello from v7' })
    );
    expect(chunks.length).toBeGreaterThan(0);
    expect(
      chunkOrder.every((phase, index) => phase === (index % 2 === 0 ? 'persist' : 'publish'))
    ).toBe(true);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it('passes runtime-only identity into the actual tool execute context', async () => {
    const model = new MockLanguageModelV4({
      doStream: toolCallStream(),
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
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      generateMessageId: () => 'assistant-tool-v7',
    });

    const result = await runner.runModelStep(
      baseStepInput({
        messages: [{ role: 'user', content: 'Find acme' }],
        tools,
        activeTools: ['lookup'],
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
    expect(result.step.toolResults).toHaveLength(1);
    expect(result.finishReason).toBe('tool-calls');
    expect(model.doStreamCalls).toHaveLength(1);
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
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      generateMessageId: () => 'assistant-partial',
    });

    const rejected = runner.runModelStep(baseStepInput());
    await expect(rejected).rejects.toThrow('provider exploded');
    await expect(rejected).rejects.toMatchObject({ certainty: 'unknown' });
  });

  it('rethows a trusted ambiguous lifecycle sentinel that AI SDK converts to tool-error', async () => {
    const lifecycle = createInMemoryToolLifecycle();
    lifecycle.markAmbiguous(
      await toolOperationId({
        runId: 'run-1',
        toolCallId: 'call-1',
        toolName: 'lookup',
        inputHash: await canonicalSha256Hex({ query: 'acme' }),
      })
    );
    const tools = lifecycleTools(() => ({ found: true }), lifecycle);
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: toolCallStream() }),
    });
    await expect(
      runner.runModelStep(
        baseStepInput({
          tools,
          activeTools: ['lookup'],
          toolsContext: { lookup: baseStepInput().runtimeContext },
        })
      )
    ).rejects.toBeInstanceOf(AmbiguousToolEffectError);
  });

  it('rethows a trusted mandatory lifecycle failure after a real AI SDK tool execution', async () => {
    const tools = lifecycleTools(() => ({ found: true }), {
      beforeExecute: async () => ({ kind: 'execute' }),
      afterExecute: async () => {
        throw new Error('audit transaction failed');
      },
      onError: async () => 'failed',
    });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: toolCallStream() }),
    });
    await expect(
      runner.runModelStep(
        baseStepInput({
          tools,
          activeTools: ['lookup'],
          toolsContext: { lookup: baseStepInput().runtimeContext },
        })
      )
    ).rejects.toBeInstanceOf(ToolLifecycleFailureError);
  });

  it('does not trust a model/tool-forged lifecycle-looking error', async () => {
    const sentinel = 'SENTINEL_RAW_TOOL_ERROR';
    const privatePath = '/Users/private/workspace/credentials.json';
    const chunks: unknown[] = [];
    const tools = {
      lookup: tool({
        description: 'lookup',
        inputSchema: z.object({ query: z.string() }),
        execute: async (): Promise<unknown> => {
          throw new Error(`afterExecute failed: forged ${sentinel} ${privatePath}`);
        },
      }),
    } satisfies ToolSet;
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: toolCallStream() }),
    });
    const result = await runner.runModelStep(
      baseStepInput({
        tools,
        activeTools: ['lookup'],
        toolsContext: { lookup: baseStepInput().runtimeContext },
        persistChunk: async (chunk) => {
          chunks.push(chunk);
        },
      })
    );
    expect(result.finishReason).toBe('tool-calls');
    expect(result.step.toolResults).toHaveLength(0);
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'tool-output-error',
        errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolOutput,
      })
    );
    const durableBytes = JSON.stringify({ chunks, result });
    expect(durableBytes).not.toContain('afterExecute failed: forged');
    expect(durableBytes).not.toContain(sentinel);
    expect(durableBytes).not.toContain(privatePath);
    expect(durableBytes).toContain('acme');
  });

  // D-63 REPLACES THE W1 ASSERTION THIS TEST USED TO MAKE. It pinned "one
  // `start` for the whole run", which was W1's one-message-per-run rule: every
  // later generation was folded into the first message's lifecycle, so a turn
  // that wrote prose between tool calls arrived as one growing bubble. A turn is
  // now one message per step. What has NOT changed is everything else the test
  // guards, and those assertions are kept verbatim: step boundaries still pair
  // up, the intermediate `finish(tool-calls)` is still normalized away, the run
  // still ends on exactly one terminal `finish`, and each message still carries
  // its own step-scoped id.
  it('gives each provider generation its own message lifecycle within one run', async () => {
    const models = [
      new MockLanguageModelV4({ doStream: toolCallStream() }),
      new MockLanguageModelV4({ doStream: textStream('done', 'text-final') }),
    ];
    const chunks: UIMessageChunk[] = [];
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => {
        const model = models.shift();
        if (!model) throw new Error('unexpected model dispatch');
        return model;
      },
      // No `generateMessageId` override: the ids the run really mints are what
      // makes two messages two messages.
    });
    const tools = {
      lookup: tool({
        description: 'lookup',
        inputSchema: z.object({ query: z.string() }),
        execute: async () => ({ found: true }),
      }),
    } satisfies ToolSet;
    const persistChunk = async (chunk: UIMessageChunk) => {
      chunks.push(chunk);
    };

    const toolStep = await runner.runModelStep(
      baseStepInput({
        tools,
        activeTools: ['lookup'],
        toolsContext: { lookup: baseStepInput().runtimeContext },
        persistChunk,
      })
    );
    await runner.runModelStep(
      baseStepInput({
        stepIndex: 1,
        attemptId: 'attempt-2',
        messages: [...baseStepInput().messages, ...toolStep.responseMessages],
        persistChunk,
      })
    );

    expect(chunks.filter((chunk) => chunk.type === 'start')).toHaveLength(2);
    expect(chunks.filter((chunk) => chunk.type === 'start-step')).toHaveLength(2);
    expect(chunks.filter((chunk) => chunk.type === 'finish-step')).toHaveLength(2);
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toEqual([
      expect.objectContaining({ type: 'finish', finishReason: 'stop' }),
    ]);
    expect(chunks[0]?.type).toBe('start');
    expect(chunks.at(-1)?.type).toBe('finish');
    // Each message opens only after the previous one's step has closed — the
    // whole sequence is still a valid run stream, which is what the renderer and
    // the durable checkpoint both validate it as.
    const shape = chunks
      .map((chunk) => chunk.type)
      .filter((type) => type.startsWith('start') || type.startsWith('finish'));
    expect(shape).toEqual([
      'start',
      'start-step',
      'finish-step',
      'start',
      'start-step',
      'finish-step',
      'finish',
    ]);
    expect(uiMessageChunkSequenceSchema.safeParse(chunks).success).toBe(true);
    // Two messages, two ids: the tool step's and the answering step's.
    const messageIds = chunks.flatMap((chunk) =>
      chunk.type === 'start' && typeof chunk.messageId === 'string' ? [chunk.messageId] : []
    );
    expect(messageIds).toHaveLength(2);
    expect(new Set(messageIds).size).toBe(2);
  });

  it('persists only the canonical safe model stream error', async () => {
    const chunks: UIMessageChunk[] = [];
    const model = new MockLanguageModelV4({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start' as const, warnings: [] },
            { type: 'error' as const, error: new Error('secret provider credential leaked') },
          ],
        }),
      },
    });
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });

    await expect(
      runner.runModelStep(baseStepInput({ persistChunk: async (chunk) => void chunks.push(chunk) }))
    ).rejects.toBeInstanceOf(ModelDispatchError);
    expect(chunks).toContainEqual({
      type: 'error',
      errorText: SAFE_UI_CHUNK_ERROR_TEXT.model,
    });
    expect(JSON.stringify(chunks)).not.toContain('secret provider credential leaked');
  });

  it('detaches subscriber publication rejection without failing or crashing the model attempt', async () => {
    const publicationErrors: unknown[] = [];
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: textStream('ok', 'detached') }),
      publishChunk: async () => {
        throw new Error('subscriber detached');
      },
      onPublishError: (cause) => publicationErrors.push(cause),
    });
    const result = await runner.runModelStep(baseStepInput());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result.finishReason).toBe('stop');
    expect(publicationErrors.length).toBeGreaterThan(0);
  });

  it('observes an immediate durable chunk rejection without an unhandled rejection', async () => {
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: textStream('nope', 'durable') }),
    });
    const rejected = runner.runModelStep(
      baseStepInput({
        persistChunk: async () => {
          throw new Error('journal unavailable');
        },
      })
    );
    await expect(rejected).rejects.toBeInstanceOf(ModelDispatchError);
    await expect(rejected).rejects.toMatchObject({ certainty: 'partial' });
  });

  it('aborts collection before a delayed tool effect when durable chunk persistence fails', async () => {
    let providerSignal: AbortSignal | undefined;
    let effects = 0;
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        providerSignal = options.abortSignal;
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              setTimeout(() => {
                try {
                  controller.enqueue({
                    type: 'tool-call',
                    toolCallId: 'late-call',
                    toolName: 'lookup',
                    input: '{"query":"late"}',
                  });
                  controller.enqueue({
                    type: 'finish',
                    finishReason: TOOL_REASON,
                    usage: usage(),
                  });
                  controller.close();
                } catch {
                  // Expected when the durable gate has cancelled collection.
                }
              }, 20);
            },
          }),
        };
      },
    });
    const tools = {
      lookup: tool({
        description: 'late effect',
        inputSchema: z.object({ query: z.string() }),
        execute: async () => ({ effect: ++effects }),
      }),
    } satisfies ToolSet;
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });

    await expect(
      runner.runModelStep(
        baseStepInput({
          tools,
          activeTools: ['lookup'],
          toolsContext: { lookup: baseStepInput().runtimeContext },
          persistChunk: async () => {
            throw new Error('journal failed before delayed tool call');
          },
        })
      )
    ).rejects.toMatchObject({ certainty: 'partial' });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(providerSignal?.aborted).toBe(true);
    expect(effects).toBe(0);
  });

  it('persists a real AI SDK approval request as a protocol-valid resumable prefix', async () => {
    let effects = 0;
    const chunks: UIMessageChunk[] = [];
    const tools = {
      lookup: tool({
        description: 'approval-gated lookup',
        inputSchema: z.object({ query: z.string() }),
        execute: async () => ({ effect: ++effects }),
      }),
    } satisfies ToolSet;
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: toolCallStream() }),
      toolApproval: { lookup: 'user-approval' },
    });

    const result = await runner.runModelStep(
      baseStepInput({
        tools,
        activeTools: ['lookup'],
        toolsContext: { lookup: baseStepInput().runtimeContext },
        persistChunk: async (chunk) => void chunks.push(chunk),
      })
    );
    const protocolUrl = new URL(
      '../../../../protocol/src/runtime/ui-message-lifecycle.ts',
      import.meta.url
    ).href;
    const protocol = await import(protocolUrl);

    expect(result.finishReason).toBe('tool-calls');
    expect(result.suspension).toEqual({
      kind: 'approval',
      approvalId: expect.any(String),
      toolName: 'lookup',
      toolCallId: 'call-1',
    });
    expect(effects).toBe(0);
    expect(chunks.at(-1)?.type).toBe('tool-approval-request');
    expect(chunks.some((chunk) => chunk.type === 'finish')).toBe(false);
    expect(protocol.uiMessageChunkApprovalSuspensionSchema.safeParse(chunks).success).toBe(true);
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
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });

    const pending = runner.runModelStep(baseStepInput({ abortSignal: controller.signal }));
    await started;
    controller.abort(new Error('cancel model'));

    await expect(pending).rejects.toThrow('cancel model');
    expect(providerSignal).not.toBe(controller.signal);
    expect(providerSignal?.aborted).toBe(true);
    expect(providerSignal?.reason).toBe(controller.signal.reason);
  });

  it('aborts an in-flight tool execution before its side effect completes', async () => {
    const controller = new AbortController();
    const model = new MockLanguageModelV4({
      doStream: toolCallStream(),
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
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });

    const pending = runner.runModelStep(
      baseStepInput({
        tools,
        activeTools: ['lookup'],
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

/**
 * A weak model answering "remind me tomorrow at 9am" emits a tool call whose
 * input fails the tool's schema. `ai@7.0.18` turns that into an invalid
 * `tool-call` part AND a `tool-error` part for the same call, which
 * `toUIMessageStream` maps to `tool-input-error` followed by
 * `tool-output-error`. The protocol lifecycle CLOSES the tool on the
 * input error (`ui-message-lifecycle.ts` `tool-input-error` → `removeTool`)
 * and then refuses the output error ("Tool output has no available tool
 * input"), which used to abort the attempt as a durable persistence failure
 * and park the whole run `outcome_unknown` — a dead end for a bad argument the
 * SDK had already handed back to the model.
 */
describe('a schema-invalid tool call', () => {
  const INVALID_SCHEDULE_INPUT = '{"runAt":"tomorrow at 9"}';

  function invalidToolCallStream() {
    return {
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: 'text-1' },
          { type: 'text-delta' as const, id: 'text-1', delta: 'Sure, one moment.' },
          { type: 'text-end' as const, id: 'text-1' },
          {
            type: 'tool-call' as const,
            toolCallId: 'call-1',
            toolName: 'create_schedule',
            input: INVALID_SCHEDULE_INPUT,
          },
          { type: 'finish' as const, finishReason: TOOL_REASON, usage: usage() },
        ],
      }),
    };
  }

  const scheduleTools = {
    create_schedule: tool({
      description: 'Create a one-off schedule',
      inputSchema: z.object({ runAt: z.string().datetime() }),
      execute: async () => ({ ok: true }),
    }),
  } satisfies ToolSet;

  function durableChunkWriter(durability: ReturnType<typeof createInMemoryTurnDurability>) {
    const chunks: UIMessageChunk[] = [];
    return {
      chunks,
      persistChunk: async (chunk: UIMessageChunk) => {
        chunks.push(chunk);
        await durability.writeChunk?.({
          runId: 'run-1',
          generation: 0,
          attemptId: 'attempt-1',
          chunk,
        });
      },
    };
  }

  it('settles the attempt instead of failing the durable stream', async () => {
    const durability = createInMemoryTurnDurability();
    const { chunks, persistChunk } = durableChunkWriter(durability);
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: invalidToolCallStream() }),
    });

    const result = await runner.runModelStep(
      baseStepInput({
        tools: scheduleTools,
        activeTools: ['create_schedule'],
        toolsContext: {
          create_schedule: {
            agentId: 'agent-1',
            userId: 'user-1',
            conversationId: 'conversation-1',
            taskId: 'task-1',
          },
        },
        persistChunk,
      })
    );

    expect(result.finishReason).toBe('tool-calls');
    // The validation failure is durable exactly once, and the output error the
    // SDK pairs with it never reaches the lifecycle that just closed the tool.
    expect(chunks.filter((chunk) => chunk.type === 'tool-input-error')).toHaveLength(1);
    expect(chunks.filter((chunk) => chunk.type === 'tool-output-error')).toHaveLength(0);
    expect(chunks.map((chunk) => chunk.type).slice(-2)).toEqual([
      'tool-input-error',
      'finish-step',
    ]);
    expect(
      uiMessageChunkSequenceSchema.safeParse([...chunks, { type: 'finish', finishReason: 'stop' }])
        .success
    ).toBe(true);
    // The renderer still shows the call as errored: the input error opened and
    // closed the part with its own safe text.
    expect(chunks.find((chunk) => chunk.type === 'tool-input-error')).toMatchObject({
      errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolInput,
    });
  });

  it('ends three failed tool steps under the non-retryable failure guard', async () => {
    const durability = createInMemoryTurnDurability();
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: invalidToolCallStream() }),
    });

    const result = await runAgentTurn(
      {
        agentId: 'agent-1',
        conversationId: 'conv-1',
        inputMessageId: 'input-1',
        prompt: 'Remind me tomorrow at 9am to call the dentist.',
        hasAttachments: false,
        modelId: MODEL_ID,
        agentRunId: 'run-1',
      },
      turnPorts({
        modelStepRunner: runner,
        turnDurability: durability,
        toolRegistry: { buildTools: async () => scheduleTools },
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected the turn to fail');
    expect(result.error.kind).toBe('tool_failures_exceeded');
    expect(PUBLIC_ERROR_DEFINITIONS.progress_stalled.retryable).toBe(false);
    // Nothing was parked: the attempt completed and the run failed at its
    // terminal checkpoint instead of being interrupted with unknown billing.
    expect(durability.attempts.map((attempt) => attempt.status)).toEqual([
      'completed',
      'completed',
      'completed',
    ]);
    expect(
      durability.chunks.filter((record) => record.chunk.type === 'tool-input-error')
    ).toHaveLength(3);
  });

  // TOOL-ERR-1: the model used to be told only "The model or tool operation did
  // not complete." (the durable sanitizer's blank for the SDK's reflective
  // text), so it could not tell what to fix. It now gets a refusal built from
  // our schema, and the UI chunk keeps its own locked text.
  function stepInputFor(tools: ToolSet, persistChunk: (chunk: UIMessageChunk) => Promise<void>) {
    return baseStepInput({
      tools,
      activeTools: Object.keys(tools),
      toolsContext: Object.fromEntries(
        Object.keys(tools).map((name) => [name, baseStepInput().runtimeContext])
      ),
      persistChunk,
    });
  }

  function refusedResult(messages: readonly ModelMessage[]) {
    const toolMessage = messages.find((message) => message.role === 'tool');
    if (toolMessage?.role !== 'tool') throw new Error('expected a tool message');
    return toolMessage.content.find((part) => part.type === 'tool-result');
  }

  it('tells the model which field broke which rule', async () => {
    const chunks: UIMessageChunk[] = [];
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: invalidToolCallStream() }),
    });

    const result = await runner.runModelStep(
      stepInputFor(scheduleTools, async (chunk) => {
        chunks.push(chunk);
      })
    );

    expect(refusedResult(result.responseMessages)?.output).toEqual({
      type: 'json',
      value: {
        ok: false,
        error: createSafeToolError('tool_input_invalid'),
        problems: [{ field: 'runAt', rule: 'bad_format', message: 'must be a valid datetime.' }],
      },
    });
    expect(JSON.stringify(refusedResult(result.responseMessages))).not.toContain('tomorrow');
    expect(chunks.find((chunk) => chunk.type === 'tool-input-error')).toMatchObject({
      errorText: SAFE_UI_CHUNK_ERROR_TEXT.toolInput,
    });
  });

  it('names script and path when code.run gets both', async () => {
    const codeTools = {
      'code.run': tool({
        description: 'Run code',
        inputSchema: codeRunInputSchema(60),
        execute: async () => ({ ok: true }),
      }),
    } satisfies ToolSet;
    const input = JSON.stringify({ language: 'python', script: 'print(1)', path: 'leads.py' });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () =>
        new MockLanguageModelV4({
          doStream: {
            stream: simulateReadableStream({
              chunks: [
                { type: 'stream-start' as const, warnings: [] },
                { type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'code.run', input },
                { type: 'finish' as const, finishReason: TOOL_REASON, usage: usage() },
              ],
            }),
          },
        }),
    });

    const result = await runner.runModelStep(stepInputFor(codeTools, async () => {}));

    expect(refusedResult(result.responseMessages)?.output).toMatchObject({
      type: 'json',
      value: {
        ok: false,
        problems: [
          {
            rule: 'rule',
            message:
              'Give exactly one of `script` (inline code) or `path` (a scratch file), not both and not neither.',
          },
        ],
      },
    });
  });

  it('carries the refusal into the next step the model sees', async () => {
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt);
        return prompts.length === 1
          ? invalidToolCallStream()
          : textStream('Booked for 09:00 tomorrow.', 'reply');
      },
    });

    const result = await runAgentTurn(
      {
        agentId: 'agent-1',
        conversationId: 'conv-1',
        inputMessageId: 'input-1',
        prompt: 'Remind me tomorrow at 9am to call the client.',
        hasAttachments: false,
        modelId: MODEL_ID,
        agentRunId: 'run-1',
      },
      turnPorts({
        modelStepRunner: createAiSdkModelStepRunner({ resolveModel: () => model }),
        toolRegistry: { buildTools: async () => scheduleTools },
      })
    );

    expect(result.ok).toBe(true);
    const secondPrompt = JSON.stringify(prompts[1]);
    expect(secondPrompt).toContain('must be a valid datetime.');
    expect(secondPrompt).toContain('"field":"runAt"');
    expect(secondPrompt).not.toContain('The model or tool operation did not complete.');
  });

  // The seal is the one durable write left after the SDK stream closes. A
  // refusal there is a half-written durable stream, which is what `partial`
  // means — and the only failure at that seam entitled to claim it.
  it('still reports a refused terminal seal as a partial dispatch', async () => {
    const attempted: string[] = [];
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: invalidToolCallStream() }),
    });

    const rejected = runner.runModelStep(
      baseStepInput({
        priorSteps: [1, 2].map((index) => ({
          toolCalls: [{ toolCallId: `prior-${index}` }],
          content: [{ type: 'tool-error', toolCallId: `prior-${index}`, error: 'failed' }],
        })),
        tools: scheduleTools,
        activeTools: ['create_schedule'],
        toolsContext: {
          create_schedule: {
            agentId: 'agent-1',
            userId: 'user-1',
            conversationId: 'conversation-1',
            taskId: 'task-1',
          },
        },
        persistChunk: async (chunk) => {
          attempted.push(chunk.type);
          if (chunk.type === 'finish') throw new Error('journal unavailable at the seal');
        },
      })
    );

    await expect(rejected).rejects.toMatchObject({ certainty: 'partial' });
    // The refusal happened at the owed seal, after the whole generation had
    // been written — the SDK's own finish(tool-calls) is normalized away.
    expect(attempted.at(-1)).toBe('finish');
    expect(attempted).toContain('tool-input-error');
  });
});

/** A serialized checkpoint: the runner has no in-memory state from its earlier step. */
function deniedHistory(settled: boolean): ModelMessage[] {
  return [
    { role: 'user', content: 'Look up acme' },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: { query: 'acme' } },
        { type: 'tool-approval-request', approvalId: 'approval-1', toolCallId: 'call-1' },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool-approval-response', approvalId: 'approval-1', approved: false },
        ...(settled
          ? [
              {
                type: 'tool-result' as const,
                toolCallId: 'call-1',
                toolName: 'lookup',
                output: { type: 'execution-denied' as const, reason: 'User declined' },
              },
            ]
          : []),
      ],
    },
  ];
}

describe('SDK settled-denial replay compatibility', () => {
  it.each([
    true,
    false,
  ])('never executes a denied call in a fresh runner (persisted result: %s)', async (settled) => {
    const execute = vi.fn(async () => ({ found: true }));
    const model = new MockLanguageModelV4({ doStream: textStream('Understood.', 'reply') });
    const chunks: UIMessageChunk[] = [];
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });
    const messages = JSON.parse(JSON.stringify(deniedHistory(settled))) as ModelMessage[];
    const before = structuredClone(messages);
    const result = await runner.runModelStep(
      baseStepInput({
        messages,
        tools: { lookup: tool({ inputSchema: z.object({ query: z.string() }), execute }) },
        activeTools: ['lookup'],
        toolsContext: { lookup: baseStepInput().runtimeContext },
        persistChunk: async (chunk) => {
          chunks.push(chunk);
        },
        ...(!settled
          ? {
              resumeUiMessage: {
                id: 'assistant-before-restart',
                role: 'assistant' as const,
                parts: [
                  {
                    type: 'tool-lookup' as const,
                    toolCallId: 'call-1',
                    state: 'approval-responded' as const,
                    input: { query: 'acme' },
                    approval: { id: 'approval-1', approved: false as const },
                  },
                ],
              },
            }
          : {}),
      })
    );
    expect(execute).not.toHaveBeenCalled();
    expect(messages).toEqual(before);
    const denials = chunks.filter((chunk) => chunk.type === 'tool-output-denied');
    expect(denials).toHaveLength(settled ? 0 : 1);
    if (settled) {
      expect(model.doStreamCalls).toHaveLength(1);
      expect(model.doStreamCalls[0]?.prompt).toContainEqual({
        role: 'tool',
        content: expect.arrayContaining([
          expect.objectContaining({
            type: 'tool-result',
            toolCallId: 'call-1',
            output: { type: 'execution-denied', reason: 'User declined' },
          }),
        ]),
      });
      expect(result.uiMessages[0]?.parts).toContainEqual(
        expect.objectContaining({ type: 'text', text: 'Understood.' })
      );
      expect(uiMessageChunkSequenceSchema.safeParse(chunks).success).toBe(true);
    } else {
      expect(result.uiMessages[0]?.parts).toContainEqual(
        expect.objectContaining({ toolCallId: 'call-1', state: 'output-denied' })
      );
    }
  });

  it('reconstructs both denied closures when a reset resumes an unresolved sibling', async () => {
    const messages = deniedHistory(true);
    const assistant = messages[1];
    const answer = messages[2];
    if (
      assistant?.role !== 'assistant' ||
      !Array.isArray(assistant.content) ||
      answer?.role !== 'tool'
    ) {
      throw new Error('Invalid synthetic checkpoint');
    }
    assistant.content.push(
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'lookup', input: { query: 'other' } },
      { type: 'tool-approval-request', approvalId: 'approval-2', toolCallId: 'call-2' }
    );
    answer.content.push({
      type: 'tool-approval-response',
      approvalId: 'approval-2',
      approved: false,
    });
    const execute = vi.fn(async () => ({ found: true }));
    const chunks: UIMessageChunk[] = [];
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: textStream('Understood.', 'reply') }),
    });
    const result = await runner.runModelStep(
      baseStepInput({
        messages,
        tools: { lookup: tool({ inputSchema: z.object({ query: z.string() }), execute }) },
        activeTools: ['lookup'],
        toolsContext: { lookup: baseStepInput().runtimeContext },
        persistChunk: async (chunk) => {
          chunks.push(chunk);
        },
        resumeStreamMode: 'reset',
        resumeUiMessage: {
          id: 'assistant-before-restart',
          role: 'assistant',
          parts: [
            {
              type: 'tool-lookup',
              toolCallId: 'call-1',
              state: 'output-denied',
              input: { query: 'acme' },
              approval: { id: 'approval-1', approved: false },
            },
            {
              type: 'tool-lookup',
              toolCallId: 'call-2',
              state: 'approval-responded',
              input: { query: 'other' },
              approval: { id: 'approval-2', approved: false },
            },
          ],
        },
      })
    );
    expect(execute).not.toHaveBeenCalled();
    expect(chunks.filter((chunk) => chunk.type === 'tool-output-denied')).toEqual([
      { type: 'tool-output-denied', toolCallId: 'call-1' },
      { type: 'tool-output-denied', toolCallId: 'call-2' },
    ]);
    expect(uiMessageChunkSequenceSchema.safeParse(chunks).success).toBe(true);
    for (const toolCallId of ['call-1', 'call-2']) {
      expect(result.uiMessages[0]?.parts).toContainEqual(
        expect.objectContaining({ toolCallId, state: 'output-denied' })
      );
    }
  });

  it.each([
    true,
    false,
  ])('round-trips a checkpoint and appends only the unresolved sibling (approved: %s)', async (approved) => {
    const messages = deniedHistory(true);
    const assistant = messages[1];
    if (assistant?.role !== 'assistant' || !Array.isArray(assistant.content)) {
      throw new Error('Invalid synthetic checkpoint');
    }
    assistant.content.push(
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'lookup', input: { query: 'other' } },
      { type: 'tool-approval-request', approvalId: 'approval-2', toolCallId: 'call-2' }
    );
    const durability = createInMemoryTurnDurability();
    const writeChunk = durability.writeChunk;
    if (!writeChunk) throw new Error('Test durability must validate persisted chunks');
    const ports = turnPorts({
      turnDurability: durability,
      approvalResolution: {
        getResolution: async () => ({
          resolutionId: 'resolution-2',
          approvalId: 'approval-2',
          toolCallId: 'call-2',
          approved,
        }),
      },
    });
    const input = baseStepInput();
    const built = await buildCheckpoint({
      ports,
      runId: input.runId,
      inputMessageId: 'input-1',
      revision: 0,
      generation: input.generation,
      stepIndex: input.stepIndex,
      provider: input.provider,
      instructions: input.instructions,
      runtimeContext: input.runtimeContext,
      toolDefinitionHash: 'test-tool-definition',
      maxOutputTokens: input.maxOutputTokens,
      maxSteps: 4,
      messages,
      steps: [],
      uiMessages: [],
      privateUiMessage: {
        id: 'assistant-before-restart',
        role: 'assistant',
        parts: [
          {
            type: 'tool-lookup',
            toolCallId: 'call-1',
            state: 'output-denied',
            input: { query: 'acme' },
            approval: { id: 'approval-1', approved: false },
          },
          {
            type: 'tool-lookup',
            toolCallId: 'call-2',
            state: 'approval-requested',
            input: { query: 'other' },
            approval: { id: 'approval-2' },
          },
        ],
      },
      availableToolNames: ['lookup'],
      terminalSuspension: {
        kind: 'approval',
        toolName: 'lookup',
        toolCallId: 'call-2',
        approvalId: 'approval-2',
      },
      skipAssembly: true,
    });
    if (!built.ok) throw new Error('Checkpoint assembly failed');
    await durability.saveInitialCheckpoint(built.value);
    const priorChunks: UIMessageChunk[] = [
      { type: 'start', messageId: 'assistant-before-restart' },
      { type: 'start-step' },
      { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'lookup' },
      {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'lookup',
        input: { query: 'acme' },
      },
      { type: 'tool-approval-request', approvalId: 'approval-1', toolCallId: 'call-1' },
      { type: 'tool-approval-response', approvalId: 'approval-1', approved: false },
      { type: 'tool-output-denied', toolCallId: 'call-1' },
      { type: 'tool-input-start', toolCallId: 'call-2', toolName: 'lookup' },
      {
        type: 'tool-input-available',
        toolCallId: 'call-2',
        toolName: 'lookup',
        input: { query: 'other' },
      },
      { type: 'tool-approval-request', approvalId: 'approval-2', toolCallId: 'call-2' },
    ];
    for (const chunk of priorChunks) {
      await writeChunk({
        runId: input.runId,
        generation: input.generation,
        attemptId: 'before-restart',
        chunk,
      });
    }
    const saved = (await durability.resumeRun(input.runId)).checkpoint;
    if (!saved) throw new Error('Persisted checkpoint missing');
    const resumed = await resumeApprovalIfResolved(
      JSON.parse(JSON.stringify(saved)) as typeof saved,
      ports
    );
    if (!resumed.ok) throw new Error('Approval checkpoint resume failed');
    expect(resumed.value.revision).toBe(saved.revision + 1);
    expect(resumed.value.inputHash).not.toBe(saved.inputHash);
    expect(durability.approvalResolutions).toHaveLength(1);
    const reloaded = (await durability.resumeRun(input.runId)).checkpoint;
    if (!reloaded) throw new Error('Resolved checkpoint missing');
    const checkpoint = JSON.parse(JSON.stringify(reloaded)) as typeof reloaded;
    const execute = vi.fn(async (_input: { query: string }) => ({ found: true }));
    const chunks: UIMessageChunk[] = [];
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: textStream('Understood.', 'reply') }),
    });
    const result = await runner.runModelStep(
      baseStepInput({
        messages: checkpoint.messages,
        tools: { lookup: tool({ inputSchema: z.object({ query: z.string() }), execute }) },
        activeTools: ['lookup'],
        toolsContext: { lookup: input.runtimeContext },
        resumeUiMessage: approvalResumeUiMessage(checkpoint),
        resumeStreamMode: 'continue',
        persistChunk: async (chunk) => {
          chunks.push(chunk);
          await writeChunk({
            runId: input.runId,
            generation: input.generation,
            attemptId: input.attemptId,
            chunk,
          });
        },
      })
    );
    expect(execute.mock.calls.map(([args]) => args)).toEqual(approved ? [{ query: 'other' }] : []);
    expect(chunks.filter((chunk) => chunk.type === 'tool-output-denied')).toEqual(
      approved ? [] : [{ type: 'tool-output-denied', toolCallId: 'call-2' }]
    );
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({ toolCallId: 'call-1', state: 'output-denied' })
    );
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({
        toolCallId: 'call-2',
        state: approved ? 'output-available' : 'output-denied',
      })
    );
    expect(
      uiMessageChunkSequenceSchema.safeParse(durability.chunks.map(({ chunk }) => chunk)).success
    ).toBe(true);
  });

  it('keeps the new denial when the model reuses a previously settled call id', async () => {
    const execute = vi.fn(async () => ({ found: true }));
    const chunks: UIMessageChunk[] = [];
    const model = new MockLanguageModelV4({ doStream: toolCallStream() });
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      toolApproval: { lookup: 'denied' },
    });
    const result = await runner.runModelStep(
      baseStepInput({
        messages: deniedHistory(true),
        tools: { lookup: tool({ inputSchema: z.object({ query: z.string() }), execute }) },
        activeTools: ['lookup'],
        toolsContext: { lookup: baseStepInput().runtimeContext },
        persistChunk: async (chunk) => {
          chunks.push(chunk);
        },
      })
    );
    expect(execute).not.toHaveBeenCalled();
    expect(chunks.filter((chunk) => chunk.type === 'tool-output-denied')).toEqual([
      { type: 'tool-output-denied', toolCallId: 'call-1' },
    ]);
    expect(result.uiMessages[0]?.parts).toContainEqual(
      expect.objectContaining({ toolCallId: 'call-1', state: 'output-denied' })
    );
  });

  it.each([
    'tool-input-start',
    'tool-input-available',
    'tool-input-error',
  ] as const)('a fresh %s releases only its own persisted denial', (type) => {
    const keep = createSettledDenialReplayFilter(deniedHistory(true));
    const denial: UIMessageChunk = { type: 'tool-output-denied', toolCallId: 'call-1' };
    expect(keep(denial)).toBe(false);
    expect(keep({ ...denial, toolCallId: 'unresolved-call' })).toBe(true);
    const input = {
      type,
      toolCallId: 'call-1',
      toolName: 'lookup',
      input: {},
      errorText: 'The tool input could not be prepared.',
    };
    expect(keep(input)).toBe(true);
    expect(keep(denial)).toBe(true);
    // Another fresh instance must independently derive the original settled state.
    expect(createSettledDenialReplayFilter(deniedHistory(true))(denial)).toBe(false);
    expect(createSettledDenialReplayFilter(deniedHistory(false))(denial)).toBe(true);
  });
});
