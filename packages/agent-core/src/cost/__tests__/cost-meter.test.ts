import { describe, expect, it } from 'vitest';

import { createInMemoryCostMeter } from '../cost-meter.js';

describe('createInMemoryCostMeter', () => {
  it('returns immutable record snapshots rather than its mutable backing collection', async () => {
    const meter = createInMemoryCostMeter();
    await meter.recordModelUsage({
      agentId: 'agent-1',
      runId: 'run-1',
      modelId: 'local/model',
      inputTokens: 3,
      outputTokens: 2,
    });

    const snapshot = meter.records;
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot[0])).toBe(true);
    expect(() => (snapshot as unknown[]).push({})).toThrow();

    await meter.recordModelUsage({
      agentId: 'agent-1',
      runId: 'run-2',
      modelId: 'local/model',
      inputTokens: 4,
    });
    expect(snapshot).toHaveLength(1);
    expect(meter.records).toHaveLength(2);
    expect(meter.totals()).toEqual({ inputTokens: 7, outputTokens: 2 });
  });

  it('validates usage records before accounting', async () => {
    const meter = createInMemoryCostMeter();
    await expect(
      meter.recordModelUsage({
        agentId: 'agent-1',
        runId: 'run-1',
        modelId: 'local/model',
        inputTokens: -1,
      })
    ).rejects.toThrow();
    await expect(
      meter.recordModelUsage({
        agentId: '',
        runId: 'run-1',
        modelId: 'local/model',
      })
    ).rejects.toThrow();
    expect(meter.records).toEqual([]);
  });
});
