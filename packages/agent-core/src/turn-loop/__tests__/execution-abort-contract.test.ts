import { tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ExecutionAbortOptions } from '../../tools/execution-control.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { wrapToolsWithToolFinishCallback } from '../tool-evidence-runtime.js';

describe('execution adapter abort contract through the actual tool lifecycle', () => {
  it.each([
    'run-only',
    'run',
    'attempt',
  ])('propagates %s abort and waits for adapter cleanup acknowledgement', async (source) => {
    const run = new AbortController();
    const attempt = new AbortController();
    const lifecycle = createInMemoryToolLifecycle();
    let entered!: () => void;
    let cleaned!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      cleaned = resolve;
    });
    let sawAbort = false;
    const tools = wrapToolsWithToolFinishCallback(
      {
        adapter: tool({
          description: 'Conforming execution adapter',
          inputSchema: z.object({}),
          execute: async (_input, options: ExecutionAbortOptions) => {
            const signal = options.abortSignal;
            if (!signal) throw new Error('Execution lost the run stop signal');
            const aborted = new Promise<void>((resolve) =>
              signal.addEventListener(
                'abort',
                () => {
                  sawAbort = true;
                  resolve();
                },
                { once: true }
              )
            );
            entered();
            await aborted;
            await cleanup;
            return { ok: false, stoppedBeforeCommit: true };
          },
        }),
      },
      undefined,
      () => 1,
      undefined,
      {
        runId: 'abort-contract',
        port: lifecycle,
        cancellation: {
          abortSignal: run.signal,
          isCancelled: async () => run.signal.aborted,
          getReason: async () => 'user_stopped',
        },
      }
    );
    const execute = tools.adapter?.execute as (
      input: unknown,
      options: unknown
    ) => Promise<unknown>;
    let settled = false;
    const pending = execute(
      {},
      { toolCallId: 'call', ...(source === 'run-only' ? {} : { abortSignal: attempt.signal }) }
    ).finally(() => {
      settled = true;
    });
    await ready;
    (source === 'attempt' ? attempt : run).abort('stop');
    await Promise.resolve();
    expect(sawAbort).toBe(true);
    expect(settled).toBe(false);
    cleaned();
    expect(await pending).toEqual({ ok: false, stoppedBeforeCommit: true });
    expect(lifecycle.operations.map(({ phase }) => phase)).toEqual(['before', 'after']);
  });
});
