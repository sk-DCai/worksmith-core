import {
  type LanguageModelUsage,
  simulateReadableStream,
  streamText,
  tool,
  wrapLanguageModel,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import { canonicalHash } from '../canonical-hash.js';
import { createModelUsageObservationMiddleware } from '../model-usage-observation.js';
import type { ModelStepInput, ModelUsageObservation } from '../types.js';

function input(observations: ModelUsageObservation[]): ModelStepInput {
  return {
    runId: 'run-1',
    generation: 0,
    stepIndex: 0,
    attemptId: 'attempt-1',
    provider: {
      providerId: 'openai',
      modelId: 'mock/model',
      keyReference: 'keychain:test',
      options: {},
    },
    instructions: 'rules',
    messages: [{ role: 'user', content: 'question' }],
    tools: {},
    activeTools: [],
    maxOutputTokens: 128,
    runtimeContext: { agentId: 'agent-1', userId: 'user-1', conversationId: 'conversation-1' },
    toolsContext: {},
    abortSignal: new AbortController().signal,
    observeUsage: async (observation) => {
      observations.push(observation);
    },
  };
}

const reported = {
  inputTokens: { total: 70, noCache: 10, cacheRead: 40, cacheWrite: 20 },
  outputTokens: { total: 9, text: 6, reasoning: 3 },
};

function model(usage = reported) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-start', id: 'text' },
          { type: 'text-delta', id: 'text', delta: 'answer' },
          { type: 'text-end', id: 'text' },
          { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
        ],
      }),
    }),
  });
}

describe('actual SDK dispatch usage observation', () => {
  it('records Anthropic one-hour writes from the provider TTL breakdown', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 70, noCache: 10, cacheRead: 10, cacheWrite: 50 },
                outputTokens: { total: 9, text: 9, reasoning: undefined },
              },
              providerMetadata: {
                anthropic: {
                  usage: {
                    cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 0 },
                  },
                },
              },
            },
          ],
        }),
      }),
    });
    await streamText({
      model: wrapLanguageModel({
        model: mock,
        middleware: createModelUsageObservationMiddleware(input(observations)),
      }),
      instructions: 'rules',
      prompt: 'question',
    }).consumeStream();
    expect(observations[1]).toMatchObject({
      cacheWrite1hTokens: 50,
      tokens: { cacheRead: 10, cacheWrite: 50 },
    });
  });

  it.each([
    ['omitted split under a uniform one-hour request', undefined, true, 50, 50],
    ['provider split takes precedence', 20, true, 20, 50],
    ['invalid split leaves write pricing unknown', 80, true, undefined, 'not-reported'],
    [
      'mixed TTL without split leaves write pricing unknown',
      undefined,
      false,
      undefined,
      'not-reported',
    ],
  ] as const)('%s', async (_label, providerSplit, uniform, expectedOneHour, expectedWrites) => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 70, noCache: 10, cacheRead: 10, cacheWrite: 50 },
                outputTokens: { total: 9, text: 9, reasoning: undefined },
              },
              providerMetadata: {
                worksmith: { cacheTtl: '1h', uniformOneHourWrites: uniform },
                anthropic: {
                  usage: {
                    cache_creation:
                      providerSplit === undefined
                        ? {}
                        : { ephemeral_1h_input_tokens: providerSplit },
                  },
                },
              },
            },
          ],
        }),
      }),
    });
    await streamText({
      model: wrapLanguageModel({
        model: mock,
        middleware: createModelUsageObservationMiddleware(input(observations)),
      }),
      instructions: 'rules',
      prompt: 'question',
    }).consumeStream();
    expect(observations[1]?.phase).toBe('finish');
    if (observations[1]?.phase !== 'finish') return;
    expect(observations[1].cacheWrite1hTokens).toBe(expectedOneHour);
    expect(observations[1].cacheWrite1hBasis).toBe(
      expectedOneHour === undefined
        ? undefined
        : providerSplit === undefined
          ? 'request-breakpoints'
          : 'provider-usage'
    );
    expect(observations[1].tokens.cacheWrite).toBe(expectedWrites);
  });

  it('never emits a one-hour basis when the aggregate write count is absent', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 20, noCache: 10, cacheRead: 10, cacheWrite: undefined },
                outputTokens: { total: 2, text: 2, reasoning: undefined },
              },
              providerMetadata: {
                worksmith: { cacheTtl: '1h', uniformOneHourWrites: true },
                anthropic: { usage: { cache_creation: { ephemeral_1h_input_tokens: 5 } } },
              },
            },
          ],
        }),
      }),
    });
    await streamText({
      model: wrapLanguageModel({
        model: mock,
        middleware: createModelUsageObservationMiddleware(input(observations)),
      }),
      instructions: 'rules',
      prompt: 'question',
    }).consumeStream();
    expect(observations[1]).toMatchObject({
      phase: 'finish',
      tokens: { cacheWrite: 'not-reported' },
    });
    if (observations[1]?.phase !== 'finish') return;
    expect(observations[1].cacheWrite1hTokens).toBeUndefined();
    expect(observations[1].cacheWrite1hBasis).toBeUndefined();
  });

  it('retains ChatGPT Responses cached input when its SDK reports it', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      provider: 'openai.responses',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 70, noCache: 30, cacheRead: 40, cacheWrite: undefined },
                outputTokens: { total: 9, text: 9, reasoning: undefined },
              },
            },
          ],
        }),
      }),
    });
    await streamText({
      model: wrapLanguageModel({
        model: mock,
        middleware: createModelUsageObservationMiddleware(input(observations)),
      }),
      instructions: 'rules',
      prompt: 'question',
    }).consumeStream();
    expect(observations[1]).toMatchObject({ tokens: { uncached: 30, cacheRead: 40 } });
  });

  it('records OpenRouter cache writes and route-reported cost beside SDK cache reads', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      provider: 'openrouter.chat',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                // The compatible SDK includes writes in noCache; OpenRouter's
                // metadata is needed to split them back out without double count.
                inputTokens: { total: 70, noCache: 30, cacheRead: 40, cacheWrite: undefined },
                outputTokens: { total: 9, text: 9, reasoning: undefined },
              },
              providerMetadata: {
                openrouter: { cacheWriteTokens: 20, reportedCostUsd: 0.0023 },
              },
            },
          ],
        }),
      }),
    });
    const wrapped = wrapLanguageModel({
      model: mock,
      middleware: createModelUsageObservationMiddleware(input(observations)),
    });
    await streamText({ model: wrapped, instructions: 'rules', prompt: 'question' }).consumeStream();
    expect(observations[1]).toMatchObject({
      tokens: { uncached: 10, cacheRead: 40, cacheWrite: 20, output: 9 },
      routeReportedCostMicrocents: 230_000,
    });
  });

  it.each<{ label: string; raw: LanguageModelUsage['raw'] }>([
    { label: 'missing raw', raw: undefined },
    { label: 'unknown object', raw: { unknown: true } },
    { label: 'string counter', raw: { cacheReadInputTokens: '0', cacheWriteInputTokens: 1 } },
    { label: 'negative counter', raw: { cacheReadInputTokens: -1, cacheWriteInputTokens: 1 } },
    { label: 'fractional counter', raw: { cacheReadInputTokens: 0, cacheWriteInputTokens: 0.5 } },
    { label: 'unsafe counter', raw: { cacheReadInputTokens: Number.MAX_SAFE_INTEGER + 1 } },
  ])('keeps Bedrock $label unreported despite SDK-normalized zeros', async ({ raw }) => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      provider: 'amazon-bedrock',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 2, text: 2, reasoning: undefined },
                raw,
              },
            },
          ],
        }),
      }),
    });
    const wrapped = wrapLanguageModel({
      model: mock,
      // Deliberately retains the input's openai route; actual SDK identity wins.
      middleware: createModelUsageObservationMiddleware(input(observations)),
    });
    await streamText({ model: wrapped, instructions: 'rules', prompt: 'question' }).consumeStream();
    expect(observations[1]).toMatchObject({
      tokens: { uncached: 10, cacheRead: 'not-reported', cacheWrite: 'not-reported', output: 2 },
    });
  });

  it('keeps other adapters on normalized SDK counts even with a Bedrock route and raw shape', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      provider: 'other-adapter',
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                ...reported,
                raw: { cacheReadInputTokens: 900, cacheWriteInputTokens: 800 },
              },
            },
          ],
        }),
      }),
    });
    const stepInput = input(observations);
    const wrapped = wrapLanguageModel({
      model: mock,
      middleware: createModelUsageObservationMiddleware({
        ...stepInput,
        provider: {
          providerId: 'bedrock',
          modelId: 'us.openai.gpt-6-sol',
          keyReference: 'keychain:provider:bedrock',
          options: {},
        },
      }),
    });
    await streamText({ model: wrapped, instructions: 'rules', prompt: 'question' }).consumeStream();
    expect(observations[1]).toMatchObject({ tokens: { cacheRead: 40, cacheWrite: 20 } });
  });

  it.each([
    true,
    false,
  ])('refuses 33 total fragments with a named pre-dispatch error and no observations (observer=%s)', async (withObserver) => {
    const observations: ModelUsageObservation[] = [];
    const mock = model();
    const runner = createAiSdkModelStepRunner({ resolveModel: () => mock });
    await expect(
      runner.runModelStep({
        ...input(observations),
        observeUsage: withObserver ? input(observations).observeUsage : undefined,
        instructionFragments: Array.from({ length: 32 }, (_, index) => ({
          name: `instruction-${index}`,
          hash: `sha256:${'a'.repeat(64)}`,
        })),
      })
    ).rejects.toMatchObject({
      name: 'ModelUsageFragmentLimitError',
      message: expect.stringContaining('32'),
      certainty: 'pre_acceptance',
      billing: { status: 'none' },
    });
    expect(mock.doStreamCalls).toHaveLength(0);
    expect(observations).toEqual([]);
  });

  it('accepts 32 total fragments without losing names or changing provider instructions', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = model();
    const runner = createAiSdkModelStepRunner({ resolveModel: () => mock });
    const instructionFragments = Array.from({ length: 31 }, (_, index) => ({
      name: `instruction-${index}`,
      hash: `sha256:${'a'.repeat(64)}`,
    }));
    await runner.runModelStep({ ...input(observations), instructionFragments });
    expect(observations[0]).toMatchObject({
      phase: 'dispatch',
      fragments: [...instructionFragments, { name: 'tools', hash: expect.any(String) }],
    });
    expect(mock.doStreamCalls).toHaveLength(1);
    expect(mock.doStreamCalls[0]?.prompt[0]).toEqual({ role: 'system', content: 'rules' });
  });
  it('records provider finish while its tool is still running', async () => {
    const observations: ModelUsageObservation[] = [];
    let releaseTool!: () => void;
    const toolWork = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let observedFinish!: () => void;
    const finished = new Promise<void>((resolve) => {
      observedFinish = resolve;
    });
    const stepInput = {
      ...input(observations),
      observeUsage: async (observation: ModelUsageObservation) => {
        observations.push(observation);
        if (observation.phase === 'finish') observedFinish();
      },
    };
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'tool-call', toolCallId: 'slow-1', toolName: 'slow', input: '{}' },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: undefined },
              usage: reported,
            },
          ],
        }),
      }),
    });
    const wrapped = wrapLanguageModel({
      model: mock,
      middleware: createModelUsageObservationMiddleware(stepInput),
    });
    let settled = false;
    const completion = streamText({
      model: wrapped,
      instructions: 'rules',
      prompt: 'question',
      tools: {
        slow: tool({
          inputSchema: z.object({}),
          execute: async () => {
            await toolWork;
            return 'finished tool';
          },
        }),
      },
    })
      .consumeStream()
      .then(() => {
        settled = true;
      });
    try {
      await finished;
      expect(settled).toBe(false);
      expect(observations[1]).toMatchObject({ phase: 'finish', tokens: { cacheRead: 40 } });
    } finally {
      releaseTool();
      await completion;
    }
  });

  it('preserves provider bytes and records the category split before the result is returned', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = model();
    const stepInput = input(observations);
    const ruleHash = await canonicalHash('rules');
    const runner = createAiSdkModelStepRunner({ resolveModel: () => mock });
    const result = await runner.runModelStep({
      ...stepInput,
      instructionFragments: [{ name: 'rules', hash: ruleHash }],
    });
    expect(result.step.usage).toMatchObject({
      inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 20 },
      outputTokenDetails: { reasoningTokens: 3 },
    });
    expect(observations).toHaveLength(2);
    expect(observations[0]).toMatchObject({
      phase: 'dispatch',
      fragments: [
        { name: 'rules', hash: ruleHash },
        { name: 'tools', hash: expect.stringMatching(/^sha256:/u) },
      ],
    });
    expect(observations[1]).toMatchObject({
      phase: 'finish',
      usageReported: true,
      responseSucceeded: true,
      tokens: { uncached: 10, cacheRead: 40, cacheWrite: 20, output: 9, reasoning: 3 },
    });
    expect(mock.doStreamCalls[0]?.prompt).toEqual([
      { role: 'system', content: 'rules' },
      { role: 'user', content: [{ type: 'text', text: 'question' }] },
    ]);
  });

  it('distinguishes explicit zero from provider fields left unreported', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 0, noCache: undefined, cacheRead: 0, cacheWrite: undefined },
                outputTokens: { total: 0, text: 0, reasoning: undefined },
              },
            },
          ],
        }),
      }),
    });
    const wrapped = wrapLanguageModel({
      model: mock,
      middleware: createModelUsageObservationMiddleware(input(observations)),
    });
    await streamText({ model: wrapped, instructions: 'rules', prompt: 'question' }).consumeStream();
    expect(observations[1]).toMatchObject({
      tokens: {
        uncached: 'not-reported',
        cacheRead: 0,
        cacheWrite: 'not-reported',
        output: 0,
        reasoning: 'not-reported',
      },
    });
  });

  it('does not observe client-resolution failures as dispatched calls', async () => {
    const observations: ModelUsageObservation[] = [];
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => {
        throw new Error('offline');
      },
    });
    await expect(runner.runModelStep(input(observations))).rejects.toThrow();
    expect(observations).toEqual([]);
  });

  it('retains reported usage even when a provider ends with an error finish', async () => {
    const observations: ModelUsageObservation[] = [];
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'finish', finishReason: { unified: 'error', raw: undefined }, usage: reported },
          ],
        }),
      }),
    });
    const wrapped = wrapLanguageModel({
      model: mock,
      middleware: createModelUsageObservationMiddleware(input(observations)),
    });
    await streamText({ model: wrapped, instructions: 'rules', prompt: 'question' }).consumeStream();
    expect(observations[1]).toMatchObject({
      responseSucceeded: false,
      usageReported: true,
      tokens: { cacheRead: 40, cacheWrite: 20 },
    });
  });
});
