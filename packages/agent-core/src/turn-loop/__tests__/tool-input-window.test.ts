import { tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import { ModelStreamStallError } from '../model-dispatch-error.js';
import { DEFAULT_TOOL_INPUT_STALL_TIMEOUT_MS } from '../stall-windows.js';
import type { ModelStepInput } from '../types.js';

// STALL-FIX-1: a provider that sends a tool argument only once it is written
// (Opus 5.5 on Bedrock Converse) is silent for as long as the model takes to
// write it. L6-2 sheet-t02 lost two generations of one `fs.write_sheet` to the
// 120 s between-chunk window that way. Driven on fake timers.

const SECOND = 1_000;
const ROWS = Array.from({ length: 400 }, (_, i) => [`2026-10-${(i % 28) + 1}`, `Job ${i}`, 85]);
const INPUT = JSON.stringify({ path: 'bookings.xlsx', rows: ROWS });

const writeSheet = tool({
  description: 'Write a spreadsheet',
  inputSchema: z.object({ path: z.string(), rows: z.array(z.array(z.unknown())) }),
});

function stepInput(): ModelStepInput {
  const runtimeContext = {
    agentId: 'agent-1',
    userId: 'user-1',
    conversationId: 'conversation-1',
    taskId: 'task-1',
  };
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
    messages: [{ role: 'user', content: 'Write the booking log' }],
    tools: { write_sheet: writeSheet },
    maxOutputTokens: 128,
    activeTools: ['write_sheet'],
    runtimeContext,
    toolsContext: { write_sheet: runtimeContext },
    abortSignal: new AbortController().signal,
    persistChunk: async () => {},
  };
}

/**
 * A provider that opens a tool input after some text, then is silent for
 * `silenceMs` before it sends the whole argument at once and finishes. With
 * `then: 'hang'` it never sends anything after the silence.
 */
function bufferedToolInput(silenceMs: number, then: 'complete' | 'hang' = 'complete') {
  let markDispatched = () => {};
  const dispatched = new Promise<void>((resolve) => {
    markDispatched = resolve;
  });
  const model = new MockLanguageModelV4({
    doStream: async () => {
      markDispatched();
      return {
        stream: new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 'text-1' });
            controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Writing it now.' });
            controller.enqueue({ type: 'text-end', id: 'text-1' });
            controller.enqueue({ type: 'tool-input-start', id: 'call-1', toolName: 'write_sheet' });
            await new Promise((resolve) => setTimeout(resolve, silenceMs));
            if (then === 'hang') return;
            controller.enqueue({ type: 'tool-input-delta', id: 'call-1', delta: INPUT });
            controller.enqueue({ type: 'tool-input-end', id: 'call-1' });
            controller.enqueue({
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'write_sheet',
              input: INPUT,
            });
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: undefined },
              usage: {
                inputTokens: {
                  total: 10,
                  noCache: 10,
                  cacheRead: undefined,
                  cacheWrite: undefined,
                },
                outputTokens: { total: 4, text: 4, reasoning: undefined },
              },
            });
            controller.close();
          },
        }),
      };
    },
  });
  return { model, dispatched };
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

describe('the stall window while a tool input is open', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lets a tool input that arrives after 150 s of silence complete', async () => {
    const { model, dispatched } = bufferedToolInput(150 * SECOND);
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });
    const outcome = track(runner.runModelStep(stepInput()));
    await dispatched;

    await vi.advanceTimersByTimeAsync(150 * SECOND + 50);

    expect(outcome.error).toBeUndefined();
    expect(outcome.settled).toBe(true);
    expect(outcome.value?.finishReason).toBe('tool-calls');
  });

  it('still ends a tool input that stays silent for the whole open-input window', async () => {
    expect(DEFAULT_TOOL_INPUT_STALL_TIMEOUT_MS).toBe(600 * SECOND);
    const { model, dispatched } = bufferedToolInput(10_000 * SECOND, 'hang');
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });
    const outcome = track(runner.runModelStep(stepInput()));
    await dispatched;

    await vi.advanceTimersByTimeAsync(600 * SECOND - 1);
    expect(outcome.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.error).toBeInstanceOf(ModelStreamStallError);
    expect(String(outcome.error)).toContain('no data for 600000ms');
  });

  it('goes back to the 120 s window once the input completes', async () => {
    let markDispatched = () => {};
    const dispatched = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const model = new MockLanguageModelV4({
      doStream: async () => {
        markDispatched();
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({
                type: 'tool-input-start',
                id: 'call-1',
                toolName: 'write_sheet',
              });
              controller.enqueue({ type: 'tool-input-delta', id: 'call-1', delta: INPUT });
              controller.enqueue({ type: 'tool-input-end', id: 'call-1' });
              controller.enqueue({
                type: 'tool-call',
                toolCallId: 'call-1',
                toolName: 'write_sheet',
                input: INPUT,
              });
              controller.enqueue({ type: 'text-start', id: 'text-1' });
              controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'And then' });
              // Then silence, with no close.
            },
          }),
        };
      },
    });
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
