import { tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { attachToolResultSummarizer } from '../../capability-boundary/tool-evidence.js';
import { projectToolFinishEvidence } from '../../memory/evidence-capture.js';
import {
  summarizeToolResultForEvidence,
  wrapToolsWithToolFinishCallback,
} from '../tool-evidence-runtime.js';
import type { EvidenceToolCallFinishEvent, Logger } from '../types.js';

describe('tool evidence runtime', () => {
  it('projects generic evidence without copying private output bodies', () => {
    const evidence = projectToolFinishEvidence({
      agentId: 'agent-1',
      conversationId: 'conversation-1',
      agentRunId: 'run-1',
      event: {
        success: true,
        toolCall: {
          toolCallId: 'call-1',
          toolName: 'read_file',
          input: { path: '/workspace/report.md', query: 'forecast' },
        },
        output: { content: 'private body', resultRefId: 'result-1' },
      },
      createdAt: 1_000,
    });

    expect(evidence?.text).toContain('/workspace/report.md');
    expect(evidence?.text).not.toContain('private body');
    expect(evidence?.sourceRefs).toContainEqual({ kind: 'result_ref', id: 'result-1' });
  });

  it('preserves synchronous results and assigns unique fallback call ids', () => {
    const events: EvidenceToolCallFinishEvent[] = [];
    const output = { ok: true };
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        lookup: tool({
          description: 'lookup',
          inputSchema: z.object({ query: z.string() }),
          execute: () => output,
        }),
      },
      async (event) => {
        events.push(event);
      },
      () => 10
    );
    const execute = wrapped.lookup?.execute as (input: unknown) => unknown;

    expect(execute({ query: 'Acme' })).toBe(output);
    expect(execute({ query: 'Beta' })).toBe(output);
    expect(events.map((event) => event.toolCall.toolCallId)).toEqual([
      'lookup:unknown:1',
      'lookup:unknown:2',
    ]);
  });

  it('preserves successful results when the best-effort callback rejects', async () => {
    const callback = async (): Promise<void> => {
      throw new Error('evidence unavailable');
    };
    const syncOutput = { shape: 'sync' };
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        sync_tool: tool({
          description: 'sync',
          inputSchema: z.object({}),
          execute: () => syncOutput,
        }),
        promise_tool: tool({
          description: 'promise',
          inputSchema: z.object({}),
          execute: async () => ({ shape: 'promise' }),
        }),
        stream_tool: tool({
          description: 'stream',
          inputSchema: z.object({}),
          execute: async function* () {
            yield { shape: 'partial' };
            yield { shape: 'complete' };
          },
        }),
      },
      callback,
      () => 10
    );

    const executeSync = wrapped.sync_tool?.execute as (() => unknown) | undefined;
    const executePromise = wrapped.promise_tool?.execute as (() => Promise<unknown>) | undefined;
    const executeStream = wrapped.stream_tool?.execute as
      | (() => AsyncIterable<unknown>)
      | undefined;
    expect(executeSync).toBeDefined();
    expect(executePromise).toBeDefined();
    expect(executeStream).toBeDefined();
    if (!executeSync || !executePromise || !executeStream) return;
    expect(executeSync()).toBe(syncOutput);
    await expect(executePromise()).resolves.toEqual({ shape: 'promise' });
    const parts: unknown[] = [];
    for await (const part of executeStream()) {
      parts.push(part);
    }
    expect(parts).toEqual([{ shape: 'partial' }, { shape: 'complete' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('preserves execution failures when the best-effort callback rejects', async () => {
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        sync_tool: tool({
          description: 'sync',
          inputSchema: z.object({}),
          execute: (): unknown => {
            throw new Error('sync failed');
          },
        }),
        promise_tool: tool({
          description: 'promise',
          inputSchema: z.object({}),
          execute: async (): Promise<unknown> => {
            throw new Error('promise failed');
          },
        }),
      },
      async () => {
        throw new Error('evidence unavailable');
      },
      () => 10
    );

    const executeSync = wrapped.sync_tool?.execute as (() => unknown) | undefined;
    const executePromise = wrapped.promise_tool?.execute as (() => Promise<unknown>) | undefined;
    expect(executeSync).toBeDefined();
    expect(executePromise).toBeDefined();
    if (!executeSync || !executePromise) return;
    expect(() => executeSync()).toThrow('sync failed');
    await expect(executePromise()).rejects.toThrow('promise failed');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('reports failed execution without creating successful evidence', async () => {
    const events: EvidenceToolCallFinishEvent[] = [];
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        read_file: tool({
          description: 'read file',
          inputSchema: z.object({ path: z.string() }),
          execute: async (_input): Promise<{ readonly ok: true }> => {
            throw new Error('not found');
          },
        }),
      },
      async (event) => {
        events.push(event);
      },
      () => 10
    );
    const execute = wrapped.read_file?.execute as (input: unknown) => Promise<unknown>;

    await expect(execute({ path: '/workspace/missing.md' })).rejects.toThrow('not found');
    expect(events).toHaveLength(1);
    expect(events[0]?.success).toBe(false);
    expect(
      projectToolFinishEvidence({
        agentId: 'agent-1',
        conversationId: 'conversation-1',
        agentRunId: 'run-1',
        event: events[0] as EvidenceToolCallFinishEvent,
        createdAt: 1_000,
      })
    ).toBeNull();
  });

  it('logs summarizer failures and falls back to generic evidence', () => {
    const warnings: string[] = [];
    const logger: Logger = {
      info: () => {},
      warn: (message) => warnings.push(message),
      error: () => {},
    };
    const definition = attachToolResultSummarizer(
      tool({
        description: 'read file',
        inputSchema: z.object({ path: z.string() }),
        execute: async ({ path }) => ({ path }),
      }),
      () => {
        throw new Error('summarizer failed');
      }
    );
    const event: EvidenceToolCallFinishEvent = {
      success: true,
      toolCall: {
        toolCallId: 'call-summary',
        toolName: 'read_file',
        input: { path: '/workspace/fallback.md' },
      },
      output: { path: '/workspace/fallback.md' },
    };

    expect(
      summarizeToolResultForEvidence({
        tool: definition,
        event,
        logger,
        runId: 'run-1',
      })
    ).toBeNull();
    expect(warnings).toEqual(['tool summarizeResult failed']);
    expect(
      projectToolFinishEvidence({
        agentId: 'agent-1',
        conversationId: 'conversation-1',
        agentRunId: 'run-1',
        event,
        createdAt: 1_000,
      })?.text
    ).toContain('/workspace/fallback.md');
  });
});
