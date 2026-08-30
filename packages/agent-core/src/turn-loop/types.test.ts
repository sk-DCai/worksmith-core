import { TRANSCRIPT_LIMITS } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { RunAgentTurnInputSchema } from './types.js';

describe('run agent turn attachment boundary', () => {
  it('accepts five durable attachment ids in order and refuses a sixth', () => {
    const attachmentIds = Array.from(
      { length: TRANSCRIPT_LIMITS.attachmentsPerMessage },
      (_unused, index) => `attachment-${String(index)}`
    );
    const input = {
      agentId: 'assistant',
      conversationId: 'conversation-1',
      inputMessageId: 'message-1',
      prompt: 'Use every attachment.',
      hasAttachments: true,
      attachmentIds,
      agentRunId: 'run-1',
    };

    expect(RunAgentTurnInputSchema.parse(input).attachmentIds).toEqual(attachmentIds);
    expect(
      RunAgentTurnInputSchema.safeParse({
        ...input,
        attachmentIds: [...attachmentIds, 'attachment-5'],
      }).success
    ).toBe(false);
  });
});
