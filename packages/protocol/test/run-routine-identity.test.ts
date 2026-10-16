import { expect, it } from 'vitest';
import { runtimeRunSchema } from '../src/index.js';

it('carries nullable durable routine identity without requiring it from older producers', () => {
  const run = {
    runId: 'runtime-receipts',
    taskId: 'task-receipts',
    inputMessageId: 'input-receipts',
    status: 'queued',
    generation: 0,
    lastSequence: null,
    cancelRequested: false,
    createdAt: '2026-10-16T12:00:00.000Z',
    updatedAt: '2026-10-16T12:00:00.000Z',
  };
  for (const routineId of [undefined, null, 'routine-receipts'])
    expect(runtimeRunSchema.safeParse({ ...run, routineId }).success).toBe(true);
  for (const routineId of ['', 7])
    expect(runtimeRunSchema.safeParse({ ...run, routineId }).success).toBe(false);
});
