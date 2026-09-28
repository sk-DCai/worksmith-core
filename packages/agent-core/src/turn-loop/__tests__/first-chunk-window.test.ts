import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import { ModelStreamStallError } from '../model-dispatch-error.js';
import type { ModelStepInput } from '../types.js';

// RT-1: the DEFAULT stall windows, driven on fake timers. A provider slow
// window on 2026-09-28 held Bedrock's first body byte for 277.7 s on a step that
// then completed; the old 300 s pre-first-chunk default cut its neighbours off.

const SECOND = 1_000;

function stepInput(): ModelStepInput {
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
    persistChunk: async () => {},
  };
}

function textStream(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 'text-1' },
        { type: 'text-delta' as const, id: 'text-1', delta: text },
        { type: 'text-end' as const, id: 'text-1' },
        {
          type: 'finish' as const,
          finishReason: { unified: 'stop' as const, raw: undefined },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 4, text: 4, reasoning: undefined },
          },
        },
      ],
    }),
  };
}

/**
 * A mock provider whose `dispatched` promise settles when the request goes out.
 * The runner does real (non-timer) async work before it dispatches and arms
 * its watchdog, so a test waits on this before it moves the fake clock.
 */
function provider(doStream: () => PromiseLike<ReturnType<typeof textStream>>) {
  let markDispatched = () => {};
  const dispatched = new Promise<void>((resolve) => {
    markDispatched = resolve;
  });
  const model = new MockLanguageModelV4({
    doStream: () => {
      markDispatched();
      return doStream();
    },
  });
  return { model, dispatched };
}

/** A provider that answers only after `silenceMs` of silence. */
function slowFirstByte(silenceMs: number) {
  return provider(async () => {
    await new Promise((resolve) => setTimeout(resolve, silenceMs));
    return textStream('worth the wait');
  });
}

/** Tracks settlement so a test can assert "still pending" at a given instant. */
function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; error?: unknown; value?: T } = { settled: false };
  promise.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error: unknown) => Object.assign(state, { settled: true, error })
  );
  return state;
}

describe('default stall windows', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    301, 450, 599,
  ])('lets a first chunk that arrives after %i s of silence complete', async (seconds) => {
    const { model, dispatched } = slowFirstByte(seconds * SECOND);
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });
    const outcome = track(runner.runModelStep(stepInput()));
    await dispatched;

    await vi.advanceTimersByTimeAsync(seconds * SECOND + 50);

    expect(outcome.error).toBeUndefined();
    expect(outcome.settled).toBe(true);
    expect(outcome.value?.finishReason).toBe('stop');
  });

  it('still ends a provider that stays silent for 600 s as a stall', async () => {
    // A dead socket: the request never resolves.
    const { model, dispatched } = provider(() => new Promise(() => {}));
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });
    const outcome = track(runner.runModelStep(stepInput()));
    await dispatched;

    await vi.advanceTimersByTimeAsync(600 * SECOND - 1);
    expect(outcome.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.error).toBeInstanceOf(ModelStreamStallError);
    expect(String(outcome.error)).toContain('no data for 600000ms');
  });

  it('keeps the 120 s between-chunk window once model content has flowed', async () => {
    const { model, dispatched } = provider(async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start' as const, warnings: [] });
          controller.enqueue({ type: 'text-start' as const, id: 'text-1' });
          controller.enqueue({ type: 'text-delta' as const, id: 'text-1', delta: 'partial' });
          // Then silence, with no close.
        },
      }),
    }));
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });
    const outcome = track(runner.runModelStep(stepInput()));
    await dispatched;

    await vi.advanceTimersByTimeAsync(120 * SECOND - 1);
    expect(outcome.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.error).toBeInstanceOf(ModelStreamStallError);
    expect(String(outcome.error)).toContain('no data for 120000ms');
  });
});
