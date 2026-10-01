import { describe, expect, it } from 'vitest';
import {
  createPublicError,
  publicErrorSchema,
  RUN_STEP_LIMIT,
  runStreamEnvelopeSchema,
} from '../src/index.js';

// STEP-CAP-1 (CL-1488): the step-limit sentence quotes the allowance from its
// constant, and a terminal envelope persisted at the old 120 still replays.
describe('the step-limit public error', () => {
  it('quotes the current allowance', () => {
    expect(RUN_STEP_LIMIT).toBe(150);
    expect(createPublicError('step_limit_reached')).toEqual({
      code: 'step_limit_reached',
      message: 'Stopped after 150 steps without finishing.',
      retryable: false,
    });
  });

  it('still reads a failed run persisted with the 120-step sentence, and nothing else', () => {
    const legacy = {
      code: 'step_limit_reached',
      message: 'Stopped after 120 steps without finishing.',
      retryable: false,
    } as const;
    expect(publicErrorSchema.safeParse(legacy).success).toBe(true);
    expect(
      runStreamEnvelopeSchema.safeParse({
        runId: 'runtime-run-1',
        sequence: 40,
        generation: 0,
        op: 'terminal',
        status: 'failed',
        error: legacy,
      }).success
    ).toBe(true);
    for (const message of [
      'Stopped after 32 steps without finishing.',
      'Stopped after 151 steps without finishing.',
    ])
      expect(publicErrorSchema.safeParse({ ...legacy, message }).success).toBe(false);
    // Another code never borrows the step-limit sentence.
    expect(publicErrorSchema.safeParse({ ...legacy, code: 'progress_stalled' }).success).toBe(
      false
    );
  });
});
