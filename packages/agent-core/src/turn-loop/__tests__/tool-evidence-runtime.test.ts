import { InvalidToolInputError, tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { attachToolResultSummarizer } from '../../capability-boundary/tool-evidence.js';
import { projectToolFinishEvidence } from '../../memory/evidence-capture.js';
import { canonicalSha256Hex } from '../canonical-hash.js';
import {
  createInMemoryToolLifecycle,
  ToolOperationConflictError,
} from '../in-memory-tool-lifecycle.js';
import {
  summarizeToolResultForEvidence,
  wrapToolsWithToolFinishCallback,
} from '../tool-evidence-runtime.js';
import { getToolEffectExecutionContext } from '../tool-execution-context.js';
import { toolOperationId } from '../tool-operation-identity.js';
import type { EvidenceToolCallFinishEvent, Logger } from '../types.js';

describe('tool evidence runtime', () => {
  const cancellation = {
    abortSignal: new AbortController().signal,
    isCancelled: async () => false,
    getReason: async () => null,
  };

  it('returns a cached result for duplicate tool delivery without repeating the effect', async () => {
    const lifecycle = createInMemoryToolLifecycle();
    let effects = 0;
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        write: tool({
          description: 'write',
          inputSchema: z.object({}),
          execute: () => ({ effect: ++effects }),
        }),
      },
      undefined,
      () => 1,
      undefined,
      { runId: 'run-1', port: lifecycle, cancellation }
    );
    const execute = wrapped.write?.execute as (
      _input: unknown,
      options: unknown
    ) => Promise<unknown>;
    const first = await execute({}, { toolCallId: 'call-1' });
    const duplicate = await execute({}, { toolCallId: 'call-1' });
    expect(duplicate).toEqual(first);
    expect(effects).toBe(1);
    expect(lifecycle.operations.map((item) => item.phase)).toEqual(['before', 'after', 'before']);
  });

  it('refuses input its tool schema rejects before any effect is reserved (CL-362)', async () => {
    const lifecycle = createInMemoryToolLifecycle();
    let effects = 0;
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        write: tool({
          description: 'write',
          inputSchema: z.object({ path: z.string() }),
          execute: () => ++effects,
        }),
      },
      undefined,
      () => 1,
      undefined,
      { runId: 'run-1', port: lifecycle, cancellation }
    );
    const execute = wrapped.write?.execute as (
      input: unknown,
      options: unknown
    ) => Promise<unknown>;
    const refused = await execute({ path: 42 }, { toolCallId: 'call-1' }).catch((error) => error);
    expect(InvalidToolInputError.isInstance(refused)).toBe(true);
    expect(lifecycle.operations).toEqual([]);
    expect(effects).toBe(0);
    // Valid input still reserves and runs.
    await execute({ path: 'a.txt' }, { toolCallId: 'call-2' });
    expect(effects).toBe(1);
  });

  it('requires a durable provider tool call id before lifecycle reservation', async () => {
    const lifecycle = createInMemoryToolLifecycle();
    let effects = 0;
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        write: tool({ description: 'write', inputSchema: z.object({}), execute: () => ++effects }),
      },
      undefined,
      () => 1,
      undefined,
      { runId: 'run-1', port: lifecycle, cancellation }
    );
    const execute = wrapped.write?.execute as (input: unknown) => Promise<unknown>;
    await expect(execute({})).rejects.toMatchObject({
      name: 'ToolLifecycleFailureError',
      phase: 'beforeExecute',
      cause: expect.objectContaining({
        message: 'durable tool execution requires a provider toolCallId',
      }),
    });
    expect(lifecycle.operations).toEqual([]);
    expect(effects).toBe(0);
  });

  it('passes the reserved provider idempotency key through typed execute options', async () => {
    const seenKeys: string[] = [];
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        write: tool({
          description: 'write',
          inputSchema: z.object({}),
          execute: (_input, options) => {
            const context = getToolEffectExecutionContext(options);
            if (context) seenKeys.push(context.providerIdempotencyKey);
            return { ok: true };
          },
        }),
      },
      undefined,
      () => 1,
      undefined,
      {
        runId: 'run-1',
        cancellation,
        port: {
          beforeExecute: async () => ({
            kind: 'execute',
            executionContext: { providerIdempotencyKey: 'provider-key-1' },
          }),
          afterExecute: async () => undefined,
          onError: async () => 'failed',
        },
      }
    );
    const execute = wrapped.write?.execute as (
      input: unknown,
      options: unknown
    ) => Promise<unknown>;
    await execute({}, { toolCallId: 'call-with-key' });
    expect(seenKeys).toEqual(['provider-key-1']);
  });

  it('hard-conflicts reuse of one tool call id with different canonical input', async () => {
    const lifecycle = createInMemoryToolLifecycle();
    let effects = 0;
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        write: tool({
          description: 'write',
          inputSchema: z.object({ value: z.number() }),
          execute: () => ++effects,
        }),
      },
      undefined,
      () => 1,
      undefined,
      { runId: 'run-1', port: lifecycle, cancellation }
    );
    const execute = wrapped.write?.execute as (
      input: unknown,
      options: unknown
    ) => Promise<unknown>;
    await execute({ value: 1 }, { toolCallId: 'same-call' });
    await expect(execute({ value: 2 }, { toolCallId: 'same-call' })).rejects.toMatchObject({
      name: 'ToolLifecycleFailureError',
      cause: expect.any(ToolOperationConflictError),
    });
    expect(effects).toBe(1);
  });

  it('uses an unambiguous length-delimited operation identity and binds every immutable field', async () => {
    const inputHash = await canonicalSha256Hex({ value: 1 });
    const left = await toolOperationId({
      runId: 'a:b',
      toolCallId: 'c',
      toolName: 'write',
      inputHash,
    });
    const right = await toolOperationId({
      runId: 'a',
      toolCallId: 'b:c',
      toolName: 'write',
      inputHash,
    });
    expect(left).not.toBe(right);

    const lifecycle = createInMemoryToolLifecycle();
    await lifecycle.beforeExecute({
      operationId: left,
      runId: 'a:b',
      toolCallId: 'c',
      toolName: 'write',
      inputHash,
      input: { value: 1 },
    });
    await expect(
      lifecycle.beforeExecute({
        operationId: left,
        runId: 'a',
        toolCallId: 'b:c',
        toolName: 'write',
        inputHash,
        input: { value: 1 },
      })
    ).rejects.toBeInstanceOf(ToolOperationConflictError);
  });

  it('replays a cached async iterable without executing its producer twice', async () => {
    const lifecycle = createInMemoryToolLifecycle();
    let effects = 0;
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        stream: tool({
          description: 'stream',
          inputSchema: z.object({}),
          execute: async function* () {
            effects += 1;
            yield 'one';
            yield 'two';
          },
        }),
      },
      undefined,
      () => 1,
      undefined,
      { runId: 'run-1', port: lifecycle, cancellation }
    );
    const execute = wrapped.stream?.execute as (
      input: unknown,
      options: unknown
    ) => Promise<AsyncIterable<unknown>>;
    const collect = async (iterable: AsyncIterable<unknown>) => {
      const items: unknown[] = [];
      for await (const item of iterable) items.push(item);
      return items;
    };
    expect(await collect(await execute({}, { toolCallId: 'stream-1' }))).toEqual(['one', 'two']);
    expect(await collect(await execute({}, { toolCallId: 'stream-1' }))).toEqual(['one', 'two']);
    expect(effects).toBe(1);
  });

  it('observes an already-aborted signal before reservation', async () => {
    const controller = new AbortController();
    controller.abort();
    const lifecycle = createInMemoryToolLifecycle();
    const wrapped = wrapToolsWithToolFinishCallback(
      { write: tool({ description: 'write', inputSchema: z.object({}), execute: () => 'bad' }) },
      undefined,
      () => 1,
      undefined,
      {
        runId: 'run-1',
        port: lifecycle,
        cancellation: {
          abortSignal: controller.signal,
          isCancelled: async () => false,
          getReason: async () => null,
        },
      }
    );
    const execute = wrapped.write?.execute as (
      input: unknown,
      options: unknown
    ) => Promise<unknown>;
    await expect(
      execute({}, { toolCallId: 'abort-1', abortSignal: controller.signal })
    ).rejects.toThrow('tool dispatch cancelled');
    expect(lifecycle.operations).toEqual([]);
  });

  it('checks abort again after reservation and immediately before execution', async () => {
    const controller = new AbortController();
    let effects = 0;
    const phases: string[] = [];
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        write: tool({ description: 'write', inputSchema: z.object({}), execute: () => ++effects }),
      },
      undefined,
      () => 1,
      undefined,
      {
        runId: 'run-1',
        cancellation: {
          abortSignal: controller.signal,
          isCancelled: async () => false,
          getReason: async () => null,
        },
        port: {
          beforeExecute: async () => {
            phases.push('reserved');
            controller.abort();
            return { kind: 'execute' };
          },
          afterExecute: async () => {
            phases.push('completed');
          },
          onError: async () => {
            phases.push('error');
            return 'failed';
          },
        },
      }
    );
    const execute = wrapped.write?.execute as (
      input: unknown,
      options: unknown
    ) => Promise<unknown>;
    await expect(
      execute({}, { toolCallId: 'abort-2', abortSignal: controller.signal })
    ).rejects.toThrow('tool dispatch cancelled');
    expect(phases).toEqual(['reserved', 'error']);
    expect(effects).toBe(0);
  });

  it('orders reservation, execution, durable completion, then best-effort evidence', async () => {
    const events: string[] = [];
    const lifecycle = {
      beforeExecute: async () => {
        events.push('reserve');
        return { kind: 'execute' as const };
      },
      afterExecute: async () => {
        events.push('complete+footprint');
      },
      onError: async () => 'failed' as const,
    };
    const wrapped = wrapToolsWithToolFinishCallback(
      {
        read: tool({
          description: 'read',
          inputSchema: z.object({}),
          execute: () => {
            events.push('execute');
            return 'ok';
          },
        }),
      },
      async () => {
        events.push('evidence');
      },
      () => 1,
      undefined,
      { runId: 'run-1', port: lifecycle, cancellation }
    );
    const execute = wrapped.read?.execute as
      | ((_input: unknown, options: unknown) => Promise<unknown>)
      | undefined;
    expect(execute).toBeDefined();
    if (!execute) return;
    await execute({}, { toolCallId: 'call-1' });
    expect(events).toEqual(['reserve', 'execute', 'complete+footprint', 'evidence']);
  });

  it('fails closed when permission reservation or durable completion fails', async () => {
    let effects = 0;
    const make = (phase: 'before' | 'after') =>
      wrapToolsWithToolFinishCallback(
        {
          write: tool({
            description: 'write',
            inputSchema: z.object({}),
            execute: () => ++effects,
          }),
        },
        undefined,
        () => 1,
        undefined,
        {
          runId: 'run-1',
          cancellation,
          port: {
            beforeExecute: async () => {
              if (phase === 'before') throw new Error('permission store unavailable');
              return { kind: 'execute' as const };
            },
            afterExecute: async () => {
              if (phase === 'after') throw new Error('audit unavailable');
            },
            onError: async () => 'failed' as const,
          },
        }
      );
    const before = make('before').write?.execute as
      | ((_input: unknown, options: unknown) => Promise<unknown>)
      | undefined;
    const after = make('after').write?.execute as
      | ((_input: unknown, options: unknown) => Promise<unknown>)
      | undefined;
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    if (!before || !after) return;
    await expect(before({}, { toolCallId: 'a' })).rejects.toMatchObject({
      name: 'ToolLifecycleFailureError',
      cause: expect.objectContaining({ message: 'permission store unavailable' }),
    });
    expect(effects).toBe(0);
    await expect(after({}, { toolCallId: 'b' })).rejects.toMatchObject({
      name: 'ToolLifecycleFailureError',
      cause: expect.objectContaining({ message: 'audit unavailable' }),
    });
    expect(effects).toBe(1);
  });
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

  it('preserves results and assigns unique fallback call ids', async () => {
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
    const execute = wrapped.lookup?.execute as (input: unknown) => Promise<unknown>;

    await expect(execute({ query: 'Acme' })).resolves.toBe(output);
    await expect(execute({ query: 'Beta' })).resolves.toBe(output);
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

    const executeSync = wrapped.sync_tool?.execute as (() => Promise<unknown>) | undefined;
    const executePromise = wrapped.promise_tool?.execute as (() => Promise<unknown>) | undefined;
    const executeStream = wrapped.stream_tool?.execute as
      | (() => Promise<AsyncIterable<unknown>>)
      | undefined;
    expect(executeSync).toBeDefined();
    expect(executePromise).toBeDefined();
    expect(executeStream).toBeDefined();
    if (!executeSync || !executePromise || !executeStream) return;
    await expect(executeSync()).resolves.toBe(syncOutput);
    await expect(executePromise()).resolves.toEqual({ shape: 'promise' });
    const parts: unknown[] = [];
    for await (const part of await executeStream()) {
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

    const executeSync = wrapped.sync_tool?.execute as (() => Promise<unknown>) | undefined;
    const executePromise = wrapped.promise_tool?.execute as (() => Promise<unknown>) | undefined;
    expect(executeSync).toBeDefined();
    expect(executePromise).toBeDefined();
    if (!executeSync || !executePromise) return;
    await expect(executeSync()).rejects.toThrow('sync failed');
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
