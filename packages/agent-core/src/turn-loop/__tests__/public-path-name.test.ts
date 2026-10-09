// CR-5 at the stream boundary: the public chunks a run persists (what the chat's
// live line, the transcript and the Log read) name the file a file-system call
// acts on by its MASKED BASE NAME, `pathName`, beside the still-redacted path.
// Nothing else of the path travels, and a name the Log's mask would change does
// not travel at all.

import { fileNameLabel } from '@worksmith/protocol';
import { simulateReadableStream, type ToolSet, tool, type UIMessageChunk } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { redactSensitiveDetailed } from '../../memory/redact-sensitive.js';
import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import type { ModelStepInput } from '../types.js';

const FOLDER = '/Users/priya-k/Clients/Kestrel Cleaning/sales-leads';
const LEAD = `${FOLDER}/harrow-bakery.md`;
/** A name the product's secret mask rewrites: the Log never shows it. */
const SECRET_NAME = 'sk-live-4f9a8b7c6d5e4f3a2b1c.txt';

/** The Log's mask (`desk-surface-store.ts`: `displayTitleFor(text).title`). */
const logMask = (text: string): string => redactSensitiveDetailed(text).value;

function oneCallStream(toolName: string, input: Record<string, unknown>) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        {
          type: 'tool-call' as const,
          toolCallId: 'call-1',
          toolName,
          input: JSON.stringify(input),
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

function stepInput(toolName: string, overrides: Partial<ModelStepInput>): ModelStepInput {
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
    messages: [{ role: 'user', content: 'Read the sales leads' }],
    tools: {},
    maxOutputTokens: 128,
    activeTools: [toolName],
    runtimeContext,
    toolsContext: { [toolName]: runtimeContext },
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

/** One call through the real runner: what it persisted, and what the tool itself was handed. */
async function runOneCall(toolName: string, input: Record<string, unknown>) {
  const chunks: UIMessageChunk[] = [];
  const handed: unknown[] = [];
  const tools = {
    [toolName]: tool({
      description: 'a file-system tool',
      // Strict, as the shipped fs tools are: a display key reaching the tool fails it.
      inputSchema: z.object({ path: z.string() }).strict(),
      execute: async (args) => {
        handed.push(args);
        return { ok: true, path: args.path };
      },
    }),
  } satisfies ToolSet;
  const runner = createAiSdkModelStepRunner({
    resolveModel: () => new MockLanguageModelV4({ doStream: oneCallStream(toolName, input) }),
  });
  await runner.runModelStep(
    stepInput(toolName, { tools, persistChunk: async (chunk) => void chunks.push(chunk) })
  );
  const available = chunks.find((chunk) => chunk.type === 'tool-input-available');
  const deltas = chunks
    .filter((chunk) => chunk.type === 'tool-input-delta')
    .map((chunk) => (chunk.type === 'tool-input-delta' ? chunk.inputTextDelta : ''))
    .join('');
  return { chunks, handed, available, replayedInput: JSON.parse(deltas) as unknown };
}

describe('the public stream names a file-system call by its masked base name', () => {
  it('carries the base name of a read, and never the absolute path or a folder of it', async () => {
    const { chunks, handed, available, replayedInput } = await runOneCall('fs.read', {
      path: LEAD,
    });

    expect(available).toMatchObject({
      input: { path: '[REDACTED_PATH]', pathName: 'harrow-bakery.md' },
    });
    // The delta replay rebuilds the same public input.
    expect(replayedInput).toEqual({ path: '[REDACTED_PATH]', pathName: 'harrow-bakery.md' });
    const persisted = JSON.stringify(chunks);
    expect(persisted).not.toContain(LEAD);
    for (const part of ['/Users', 'priya-k', 'Clients', 'Kestrel Cleaning', 'sales-leads']) {
      expect(persisted).not.toContain(part);
    }
    // The tool ran on the real path, with no display key in its arguments.
    expect(handed).toEqual([{ path: LEAD }]);
  });

  it('names the folder a listing looks in', async () => {
    const { available } = await runOneCall('fs.list', { path: `${FOLDER}/` });

    expect(available).toMatchObject({
      input: { path: '[REDACTED_PATH]', pathName: 'sales-leads' },
    });
  });

  it('names the file a write produces', async () => {
    const { available } = await runOneCall('fs.write_sheet', {
      path: `${FOLDER}/summary.xlsx`,
    });

    expect(available).toMatchObject({ input: { pathName: 'summary.xlsx' } });
  });

  it('drops a name the Log’s mask would change, exactly as the Log does', async () => {
    const secretPath = `${FOLDER}/${SECRET_NAME}`;
    // The Log's own rule refuses this name…
    expect(fileNameLabel(secretPath, logMask)).toBeNull();

    const { chunks, available } = await runOneCall('fs.read', { path: secretPath });

    // …so the stream carries the verb's object as nothing at all.
    expect(available).toMatchObject({ input: { path: '[REDACTED_PATH]' } });
    expect(available?.type === 'tool-input-available' && available.input).not.toHaveProperty(
      'pathName'
    );
    const persisted = JSON.stringify(chunks);
    expect(persisted).not.toContain('sk-live');
    expect(persisted).not.toContain('4f9a8b7c6d5e4f3a2b1c');
  });

  it('agrees with the Log’s rule name for name', async () => {
    for (const name of ['harrow-bakery.md', 'Q3 invoices.xlsx', 'password=hunter2.txt']) {
      const path = `${FOLDER}/${name}`;
      const { available } = await runOneCall('fs.read', { path });
      const shown =
        available?.type === 'tool-input-available'
          ? (available.input as { pathName?: string }).pathName
          : undefined;
      expect(shown ?? null).toBe(fileNameLabel(path, logMask));
    }
  });

  it('never names a home folder, which would be a username', async () => {
    const { chunks, available } = await runOneCall('fs.list', { path: '/Users/priya-k' });

    expect(available).toMatchObject({ input: { path: '[REDACTED_PATH]' } });
    expect(JSON.stringify(chunks)).not.toContain('priya-k');
  });

  it('adds nothing to a path the stream already shows, or to a tool that is not a file tool', async () => {
    const relative = await runOneCall('fs.read', { path: 'notes/harrow-bakery.md' });
    expect(relative.available).toMatchObject({ input: { path: 'notes/harrow-bakery.md' } });
    expect(
      relative.available?.type === 'tool-input-available' && relative.available.input
    ).not.toHaveProperty('pathName');

    const other = await runOneCall('web.fetch', { path: LEAD });
    expect(JSON.stringify(other.chunks)).not.toContain('harrow-bakery');
  });
});
