import { describe, expect, it } from 'vitest';
import {
  channelMap,
  createPublicError,
  retryRunRequestSchema,
  retryRunResponseSchema,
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
