import { describe, expect, it } from 'vitest';
import { getGatedToolMetadata, hasFilesystemTarget } from '../tool-metadata.js';
import type { DurableDelegationRequest } from './delegation-port.js';
import { buildDurableDelegationTools } from './delegation-tools.js';
import {
  DELEGATION_PERMISSION_KEY,
  DELEGATION_PERMISSION_TARGET,
  DURABLE_DELEGATION_TOOL_NAME,
} from './permission-keys.js';

const parent = {
  runtimeRunId: 'runtime-parent',
  productRunId: 'run-parent',
  taskId: 'task-parent',
  agentId: 'agent-parent',
};

function harness() {
  const seen: DurableDelegationRequest[] = [];
  const tools = buildDurableDelegationTools({
    port: {
      enqueue: async (request) => {
        seen.push(request);
        return { queued: true, taskId: 'task-child', runId: 'runtime-child' };
      },
    },
    parent: () => parent,
    deliveryScope: () => parent.runtimeRunId,
  });
  return { seen, tools };
}

async function call(tools: ReturnType<typeof buildDurableDelegationTools>) {
  const definition = tools[DURABLE_DELEGATION_TOOL_NAME] as {
    execute(input: unknown, execution: unknown): Promise<Record<string, unknown>>;
  };
  return definition.execute(
    { instructions: 'Inspect the build failure.', expectedOutput: 'A concise diagnosis.' },
    { toolCallId: 'call-1' }
  );
}

describe('durable delegation tool', () => {
  it('is gated ask-by-default under a non-filesystem target', () => {
    const definition = harness().tools[DURABLE_DELEGATION_TOOL_NAME];
    const metadata = getGatedToolMetadata(definition);
    expect(metadata?.permissionKey).toBe(DELEGATION_PERMISSION_KEY);
    expect(hasFilesystemTarget(definition)).toBe(false);
    expect(metadata?.summarize({ instructions: 'Inspect the build failure.' })).toMatchObject({
      target: DELEGATION_PERMISSION_TARGET,
      riskProfile: 'medium',
    });
  });

  it('derives identity from the runtime context and returns only a queued handle', async () => {
    const { seen, tools } = harness();
    const result = await call(tools);
    expect(seen).toEqual([
      {
        delegationKey: 'runtime-parent\0call-1',
        parent,
        toolCallId: 'call-1',
        instructions: 'Inspect the build failure.',
        expectedOutput: 'A concise diagnosis.',
      },
    ]);
    expect(result).toMatchObject({
      ok: true,
      queued: true,
      taskId: 'task-child',
      runId: 'runtime-child',
    });
    expect(result).not.toHaveProperty('result');
  });

  it('fails closed before the port without trusted parent identity', async () => {
    let called = false;
    const tools = buildDurableDelegationTools({
      port: {
        enqueue: async () => {
          called = true;
          return { queued: true, taskId: 'task-child', runId: 'runtime-child' };
        },
      },
      parent: () => null,
      deliveryScope: () => null,
    });
    await expect(call(tools)).resolves.toMatchObject({ queued: false, refusal: 'unavailable' });
    expect(called).toBe(false);
  });
});
