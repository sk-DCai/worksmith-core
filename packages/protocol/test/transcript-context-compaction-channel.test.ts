import { describe, expect, it } from 'vitest';
import { channelMap } from '../src/index.js';

describe('transcript context compaction channel', () => {
  it('accepts only the agent and idempotency key', () => {
    expect(
      channelMap.transcript.compactAgentContext.request.parse({
        agentId: 'agent-atlas',
        clientRequestId: 'compact-request-1',
      })
    ).toEqual({ agentId: 'agent-atlas', clientRequestId: 'compact-request-1' });

    expect(() =>
      channelMap.transcript.compactAgentContext.request.parse({
        agentId: 'agent-atlas',
        clientRequestId: 'compact-request-1',
        authorId: 'renderer-chosen-author',
      })
    ).toThrow();
    expect(() =>
      channelMap.transcript.compactAgentContext.request.parse({
        agentId: 'agent-atlas',
        clientRequestId: 'compact-request-1',
        body: { parts: [{ type: 'context-reset', requestedBy: 'user' }] },
      })
    ).toThrow();
  });
});
