import { RUN_STEP_LIMIT, TRANSCRIPT_LIMITS } from '@worksmith/protocol';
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

describe('run agent turn step ceiling', () => {
  const input = {
    agentId: 'assistant',
    conversationId: 'conversation-1',
    inputMessageId: 'message-1',
    prompt: 'Draft the weekly bookings summary.',
    hasAttachments: false,
    agentRunId: 'run-1',
  };

  it('accepts a 150-step task allowance and the 120 that older runs carry, and nothing wider', () => {
    expect(RUN_STEP_LIMIT).toBe(150);
    const parse = (maxSteps: number) => RunAgentTurnInputSchema.safeParse({ ...input, maxSteps });
    expect(parse(RUN_STEP_LIMIT).success).toBe(true);
    expect(parse(120).success).toBe(true);
    expect(parse(RUN_STEP_LIMIT + 1).success).toBe(false);
  });
});
