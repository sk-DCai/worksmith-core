import { describe, expect, it } from 'vitest';
import {
  channelMap,
  createPublicError,
  retryRunRequestSchema,
  retryRunResponseSchema,
  runRetrySchema,
  taskTurnSchema,
} from '../src/index.js';

describe('retry-run contract', () => {
  it('accepts just a source run and idempotency key on the additive channel', () => {
    const request = { runId: 'failed-run', clientRequestId: 'retry-request' };
    expect(channelMap.agent.retryRun.request.parse(request)).toEqual(request);
    for (const extra of [
      { content: 'override' },
      { attachmentIds: ['foreign'] },
      { agentId: 'other' },
    ]) {
      expect(retryRunRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
    }
    expect(retryRunRequestSchema.safeParse({ runId: 'failed-run' }).success).toBe(false);
    expect(
      retryRunResponseSchema.parse({ ok: false, error: createPublicError('conflict') }).ok
    ).toBe(false);
  });
});

it('accepts the additive retry fact and bounded public conflict details', () => {
  expect(runRetrySchema.parse({ allowed: true })).toEqual({ allowed: true });
  for (const reason of [
    'not_failed',
    'superseded',
    'completed_external_action',
    'unresolved_effect',
    'agent_paused',
    'agent_archived',
  ]) {
    expect(runRetrySchema.parse({ allowed: false, reason })).toEqual({ allowed: false, reason });
    expect(
      retryRunResponseSchema.parse({
        ok: false,
        error: { ...createPublicError('conflict'), details: { reason } },
      })
    ).toMatchObject({ error: { details: { reason } } });
  }
  expect(
    retryRunResponseSchema.safeParse({
      ok: false,
      error: { ...createPublicError('conflict'), details: { reason: 'secret exception text' } },
    }).success
  ).toBe(false);
});

it('adds optional nullable lineage without requiring it from older turn writers', () => {
  const turn = {
    runId: 'turn-run',
    prompt: 'Hello',
    projectId: null,
    selection: {
      providerId: 'anthropic',
      model: 'claude-opus-4-1',
      effort: 'medium',
      speed: 'standard',
    },
    status: 'done',
    createdAt: '2026-10-16T00:00:00.000Z',
  };
  expect(taskTurnSchema.parse(turn)).not.toHaveProperty('retryOfRunId');
  expect(taskTurnSchema.parse({ ...turn, retryOfRunId: null }).retryOfRunId).toBeNull();
  expect(taskTurnSchema.parse({ ...turn, retryOfRunId: 'source-run' }).retryOfRunId).toBe(
    'source-run'
  );
  expect(taskTurnSchema.safeParse({ ...turn, retryOfRunId: '' }).success).toBe(false);
});
