// PRIV-1 at the stream boundary: the chunks the runner persists (the public
// projection every transcript, replay, Log and receipt reads) carry a spaced
// private path as the placeholder alone — never "[REDACTED_PATH] Cart Sales
// Tracker.xlsx", which is what a live fs.write_sheet stored before.

import { simulateReadableStream, type ToolSet, tool, type UIMessageChunk } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import type { ModelStepInput } from '../types.js';

const SPACED_PATH = '/Users/jo/Work/Coffee Cart Sales Tracker.xlsx';

function writeSheetCallStream() {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        {
          type: 'tool-call' as const,
          toolCallId: 'call-1',
          toolName: 'fs.write_sheet',
          input: JSON.stringify({ path: SPACED_PATH }),
        },
        {
          type: 'finish' as const,
          finishReason: { unified: 'tool-calls' as const, raw: undefined },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 4, text: 4, reasoning: undefined },
          },
        },
      ],
    }),
  };
}

function stepInput(overrides: Partial<ModelStepInput>): ModelStepInput {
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
    messages: [{ role: 'user', content: 'Make the tracker' }],
    tools: {},
    maxOutputTokens: 128,
    activeTools: [],
    runtimeContext,
    toolsContext: { 'fs.write_sheet': runtimeContext },
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

describe('a spaced private path in the persisted stream', () => {
  it('is the placeholder alone in an fs.write_sheet input and output', async () => {
    const chunks: UIMessageChunk[] = [];
    const tools = {
      'fs.write_sheet': tool({
        description: 'write a sheet',
        inputSchema: z.object({ path: z.string() }),
        execute: async ({ path }) => ({ ok: true, path, format: 'xlsx' }),
      }),
    } satisfies ToolSet;
    const runner = createAiSdkModelStepRunner({
      resolveModel: () => new MockLanguageModelV4({ doStream: writeSheetCallStream() }),
    });

    await runner.runModelStep(
      stepInput({
        tools,
        activeTools: ['fs.write_sheet'],
        persistChunk: async (chunk) => void chunks.push(chunk),
      })
    );

    const input = chunks.find((chunk) => chunk.type === 'tool-input-available');
    // CR-5: the input also carries the file's masked base name, as its own field.
    expect(input).toMatchObject({
      input: { path: '[REDACTED_PATH]', pathName: 'Coffee Cart Sales Tracker.xlsx' },
    });
    const output = chunks.find((chunk) => chunk.type === 'tool-output-available');
    expect(output).toMatchObject({ output: { path: '[REDACTED_PATH]' } });
    const persisted = JSON.stringify(chunks);
    expect(persisted).toContain('"path":"[REDACTED_PATH]"');
    expect(persisted).not.toContain('/Users/jo/Work');
    // Outside that one field, no word of the name leaks (the PRIV-1 tail form).
    const outsideName = persisted.replace(
      /\\*"pathName\\*":\\*"Coffee Cart Sales Tracker\.xlsx\\*"/gu,
      ''
    );
    expect(outsideName).not.toContain('Cart Sales Tracker');
  });
});
