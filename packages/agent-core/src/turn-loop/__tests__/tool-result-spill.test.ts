import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool } from 'ai';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createDirectorySpillStore, type SpillStore } from '../../spill/local-store.js';
import {
  createToolResultSpill,
  SPILL_MAX_INLINE_BYTES,
  utf8ByteLength,
} from '../../spill/policy.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { wrapToolsWithToolFinishCallback } from '../tool-evidence-runtime.js';
import type { EvidenceToolCallFinishEvent } from '../types.js';

const cancellation = {
  abortSignal: new AbortController().signal,
  isCancelled: async () => false,
  getReason: async () => null,
};

const roots: string[] = [];

function tempStore(): SpillStore {
  const root = mkdtempSync(join(tmpdir(), 'worksmith-spill-runtime-'));
  roots.push(root);
  return createDirectorySpillStore({ directory: async () => root });
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

/** A tool result far over the inline cap, with recognizable ends. */
function oversizedStdout(): string {
  return `HEAD-MARKER${'M'.repeat(SPILL_MAX_INLINE_BYTES * 2)}TAIL-MARK`;
}

function toolsReturning(value: unknown) {
  return {
    'shell.run': tool({
      description: 'run',
      inputSchema: z.object({}),
      execute: () => value,
    }),
    'fs.read': tool({
      description: 'read',
      inputSchema: z.object({}),
      execute: () => value,
    }),
  };
}

function executeOf(tools: Record<string, unknown>, name: string) {
  const definition = tools[name] as { execute: (input: unknown, options: unknown) => unknown };
  return definition.execute;
}

describe('tool-result spill at the tool pipeline seam', () => {
  it('spills an oversized result, keeps the call successful, and stays under the cap', async () => {
    const store = tempStore();
    const events: EvidenceToolCallFinishEvent[] = [];
    const stdout = oversizedStdout();
    const wrapped = wrapToolsWithToolFinishCallback(
      toolsReturning({ ok: true, stdout }),
      async (event) => {
        events.push(event);
      },
      () => 1,
      undefined,
      undefined,
      createToolResultSpill({ store })
    );

    const result = (await executeOf(wrapped, 'shell.run')({}, { toolCallId: 'call-1' })) as {
      readonly ok: boolean;
      readonly stdout: string;
    };

    // The call succeeded and the shape survived.
    expect(result.ok).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.success).toBe(true);
    // The model-visible text is head + tail + locator, inside the cap.
    expect(utf8ByteLength(JSON.stringify(result))).toBeLessThanOrEqual(SPILL_MAX_INLINE_BYTES);
    expect(result.stdout.startsWith('HEAD-MARKER')).toBe(true);
    expect(result.stdout).toContain('TAIL-MARK\n\n(Excerpt: ');
    const locator = /saved at (?<path>.+?); read any part/u.exec(result.stdout)?.groups
      ?.path as string;
    // Named by the provider's call id, so the pointer and the ledger agree.
    expect(locator.endsWith('/call-1.txt')).toBe(true);
    expect(await readFile(locator, 'utf8')).toBe(stdout);
  });

  it('records the bounded result durably, so a replayed call shows the model the same bytes', async () => {
    const lifecycle = createInMemoryToolLifecycle();
    const wrapped = wrapToolsWithToolFinishCallback(
      toolsReturning({ ok: true, stdout: oversizedStdout() }),
      undefined,
      () => 1,
      undefined,
      { runId: 'run-1', port: lifecycle, cancellation },
      createToolResultSpill({ store: tempStore() })
    );
    const execute = executeOf(wrapped, 'shell.run');

    const first = await execute({}, { toolCallId: 'call-1' });
    const replayed = await execute({}, { toolCallId: 'call-1' });

    expect(replayed).toEqual(first);
    expect(utf8ByteLength(JSON.stringify(replayed))).toBeLessThanOrEqual(SPILL_MAX_INLINE_BYTES);
  });

  it('keeps the call successful, and still bounded, when the spill store cannot write', async () => {
    const stdout = oversizedStdout();
    const warnings: string[] = [];
    const wrapped = wrapToolsWithToolFinishCallback(
      toolsReturning({ ok: true, stdout }),
      undefined,
      () => 1,
      undefined,
      undefined,
      createToolResultSpill({
        store: {
          saveText: async () => {
            throw new Error('EACCES: permission denied');
          },
        },
        logger: { warn: (message) => warnings.push(message) },
      })
    );

    const result = (await executeOf(wrapped, 'shell.run')({}, { toolCallId: 'call-1' })) as {
      readonly ok: boolean;
      readonly stdout: string;
    };

    expect(result.ok).toBe(true);
    expect(utf8ByteLength(JSON.stringify(result))).toBeLessThanOrEqual(SPILL_MAX_INLINE_BYTES);
    expect(result.stdout).toContain('The full output could not be saved.');
    expect(warnings).toEqual(['tool result spill failed']);
  });

  it('never spills a read-family result', async () => {
    const stdout = oversizedStdout();
    const wrapped = wrapToolsWithToolFinishCallback(
      toolsReturning({ ok: true, stdout }),
      undefined,
      () => 1,
      undefined,
      undefined,
      createToolResultSpill({ store: tempStore() })
    );

    const result = (await executeOf(wrapped, 'fs.read')({}, { toolCallId: 'call-1' })) as {
      readonly stdout: string;
    };

    expect(result.stdout).toBe(stdout);
  });

  it('leaves every result inline when no spill transform is wired', async () => {
    const stdout = oversizedStdout();
    const wrapped = wrapToolsWithToolFinishCallback(
      toolsReturning({ ok: true, stdout }),
      undefined,
      () => 1
    );

    const result = (await executeOf(wrapped, 'shell.run')({}, { toolCallId: 'call-1' })) as {
      readonly stdout: string;
    };

    expect(result.stdout).toBe(stdout);
  });
});
