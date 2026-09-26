// L1-7d PIN: the AI SDK starts NO tool `execute` until the model call has ended.
//
// L1-7c's resend-safe rule depends on it (`transport-retry.ts`): a stream cut
// after the reply started is re-sent only while no tool call of the step was
// dispatched, and "dispatched" is read from `onToolExecutionStart`. That is only
// sound while the SDK queues a finished `tool-call` chunk and executes it once
// the provider's stream has finished (ai@7.0.113, `executeToolsFromStream`). An
// upgrade that starts tools as their call chunk arrives would make a cut after
// that chunk look resend-safe while the tool is already running, so this fails
// loudly first. Real `ai` stream path; only the provider is a mock.
import { jsonSchema, streamText, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4['doStream']>>['stream'] extends ReadableStream<infer P>
    ? P
    : never;

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};

/** Streamed input for one call, then two complete parallel calls; the model call has NOT ended. */
const CALLS: readonly StreamPart[] = [
  { type: 'tool-input-start', id: 'call-1', toolName: 'write_note' },
  { type: 'tool-input-delta', id: 'call-1', delta: '{}' },
  { type: 'tool-input-end', id: 'call-1' },
  { type: 'tool-call', toolCallId: 'call-1', toolName: 'write_note', input: '{}' },
  { type: 'tool-call', toolCallId: 'call-2', toolName: 'write_note', input: '{}' },
];

/**
 * A provider that sends `CALLS`, then holds its stream open until `end` is
 * called with how the model call ends: a normal finish, or a dropped connection.
 */
function heldModel() {
  let end: ((how: 'finish' | 'cut') => void) | undefined;
  const ended = new Promise<'finish' | 'cut'>((resolve) => {
    end = resolve;
  });
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream<StreamPart>({
        async start(controller) {
          for (const part of CALLS) controller.enqueue(part);
          if ((await ended) === 'cut') {
            controller.error(new TypeError('terminated'));
            return;
          }
          controller.enqueue({
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: undefined },
            usage,
          });
          controller.close();
        },
      }),
    }),
  });
  return { model, end: (how: 'finish' | 'cut') => end?.(how) };
}

async function runHeld(how: 'finish' | 'cut') {
  const execute = vi.fn(async () => 'written');
  const started = vi.fn();
  const { model, end } = heldModel();
  const result = streamText({
    model,
    prompt: 'write two notes',
    tools: {
      write_note: tool({
        inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
        execute,
      }),
    },
    onToolExecutionStart: started,
    onError: () => {},
  });
  const calls: string[] = [];
  let executedBeforeEnd = -1;
  let cut: unknown;
  try {
    for await (const part of result.fullStream) {
      if (part.type !== 'tool-call') continue;
      calls.push(part.toolCallId);
      if (calls.length < 2) continue;
      // Both calls are complete and handed out. Give the SDK every chance to
      // start them early before the model call ends.
      for (let tick = 0; tick < 20; tick += 1) await new Promise((r) => setTimeout(r, 1));
      executedBeforeEnd = execute.mock.calls.length + started.mock.calls.length;
      end(how);
    }
  } catch (error) {
    cut = error;
  }
  return { calls, executedBeforeEnd, execute, started, cut };
}

describe('AI SDK tool execution waits for the model call to end (pins L1-7c)', () => {
  it('starts no execute while the model call is open, then runs both parallel calls', async () => {
    const run = await runHeld('finish');
    expect(run.calls).toEqual(['call-1', 'call-2']);
    expect(run.executedBeforeEnd).toBe(0);
    expect(run.cut).toBeUndefined();
    expect(run.execute).toHaveBeenCalledTimes(2);
    expect(run.started).toHaveBeenCalledTimes(2);
  });

  it('never executes a complete call whose model call was cut before it ended', async () => {
    const run = await runHeld('cut');
    expect(run.calls).toEqual(['call-1', 'call-2']);
    expect(run.executedBeforeEnd).toBe(0);
    expect(run.cut).toBeInstanceOf(TypeError);
    expect(run.execute).not.toHaveBeenCalled();
    expect(run.started).not.toHaveBeenCalled();
  });
});
