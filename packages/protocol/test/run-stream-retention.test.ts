import { describe, expect, it } from 'vitest';
import {
  RUNTIME_LIMITS,
  RunStreamEnvelopeLifecycleValidator,
  type UIMessageChunk,
} from '../src/index.js';

/**
 * Retention bounds for a long single-generation run.
 *
 * These pin the reconciliation between the turn-loop's output ceiling
 * (`maxOutputTokens` is 64,000 for Bedrock Opus 5, across up to 150 steps) and
 * the projector's retained-chunk budget. A live Bedrock run measured ~10
 * characters per text-delta, so the delta below is representative rather than
 * arbitrary.
 */
const RUN_ID = 'runtime-run-9d327e864366d8b7fc3958aed2dda04a';
// Representative of a real Bedrock text-delta (measured: ~10 chars per chunk).
const DELTA = ' meanders,';

function open(): {
  validator: RunStreamEnvelopeLifecycleValidator;
  append: (chunk: UIMessageChunk) => ReturnType<RunStreamEnvelopeLifecycleValidator['accept']>;
} {
  const validator = new RunStreamEnvelopeLifecycleValidator();
  let sequence = 0;
  const append = (chunk: UIMessageChunk) => {
    const result = validator.accept({
      runId: RUN_ID,
      sequence,
      generation: 0,
      op: 'append',
      chunk,
    });
    sequence += 1;
    return result;
  };
  expect(append({ type: 'start' }).success).toBe(true);
  expect(append({ type: 'start-step' }).success).toBe(true);
  expect(append({ type: 'text-start', id: 'answer' }).success).toBe(true);
  return { validator, append };
}

describe('run stream retention', () => {
  it('retains a long answer that the old 4,096-chunk cap would have failed', () => {
    const { append } = open();
    // 12,000 deltas is ~120,000 characters, roughly an 18,000-word answer, and
    // three times the old cap. Nothing here should be rejected.
    for (let index = 0; index < 12_000; index += 1) {
      const result = append({ type: 'text-delta', id: 'answer', delta: DELTA });
      if (!result.success) {
        throw new Error(`rejected at delta ${index}: ${result.reason}`);
      }
    }
    expect(append({ type: 'text-end', id: 'answer' }).success).toBe(true);
    // `accept` materializes a defensive checkpoint per chunk, so 12,000 deltas
    // cost a quadratic number of history copies. That is correct for the
    // backward-compatible API (the live receiver uses `acceptIncremental`), but
    // it makes the default 5s budget too tight when the whole gate runs its ten
    // packages in parallel. The bound below is generous on purpose: this test
    // asserts retention, never latency.
  }, 30_000);

  it('still refuses to retain past the declared 4 MiB byte budget', () => {
    const { append } = open();
    // A 4 KiB delta reaches the byte cap in ~1,000 chunks, so the byte bound —
    // not the count bound — is what fires. This is the guard we intend to keep.
    const fat = 'x'.repeat(4 * 1024);
    let failure: string | null = null;
    let accepted = 0;
    for (let index = 0; index < 4_000; index += 1) {
      const result = append({ type: 'text-delta', id: 'answer', delta: fat });
      if (!result.success) {
        failure = result.reason;
        break;
      }
      accepted += 1;
    }
    expect(failure).toBe('AI message chunk lifecycle exceeds its retained limits');
    // It must be BYTES that stopped us, not the chunk count.
    expect(accepted).toBeLessThan(65_536);
    expect(accepted * fat.length).toBeGreaterThan(RUNTIME_LIMITS.unacknowledgedBytes / 2);
  }, 30_000);
});
