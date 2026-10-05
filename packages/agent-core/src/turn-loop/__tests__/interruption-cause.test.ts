import { attemptInterruptionCauseSchema } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { attemptInterruptionCause, type InterruptionFacts } from '../interruption-cause.js';
import { ModelStreamStallError } from '../model-dispatch-error.js';
import { createStallWindows } from '../stall-windows.js';
import { interruptionRecord } from '../turn-outcomes.js';

// INTERRUPT-CAUSE-1: the closed cause beside each interrupted attempt's reason.

const facts = (overrides: Partial<InterruptionFacts> = {}): InterruptionFacts => ({
  interruptedDelivery: false,
  lifecycleFailure: false,
  dispatchRecorded: true,
  duringCallCancellation: false,
  spendRefusal: undefined,
  preAcceptanceRejection: undefined,
  interruption: 'stream_error',
  cause: new Error('odd'),
  ...overrides,
});

describe('the cause of an interrupted attempt', () => {
  it.each([
    [{ interruptedDelivery: true }, { kind: 'tool_delivery_lost' }],
    [{ lifecycleFailure: true }, { kind: 'tool_lifecycle' }],
    [{ dispatchRecorded: false }, { kind: 'dispatch_marker_failed' }],
    [{ duringCallCancellation: true }, { kind: 'cancelled' }],
    [{ spendRefusal: 'over_ceiling' as const }, { kind: 'spend_refused', code: 'over_ceiling' }],
    [
      { preAcceptanceRejection: { kind: 'rate_limited' as const, statusCode: 429 } },
      { kind: 'provider_rejected', code: 'rate_limited', status: 429 },
    ],
    [{ interruption: 'durable_chunk_refused' as const }, { kind: 'stream_refused' }],
    [{ interruption: 'stream_stalled_before_output' as const }, { kind: 'stall_no_output' }],
    [
      {
        interruption: 'stream_stalled_after_output' as const,
        cause: new ModelStreamStallError(600_000, 'tool_input'),
      },
      { kind: 'stall_open_tool_input' },
    ],
    [
      {
        interruption: 'stream_stalled_after_output' as const,
        cause: new ModelStreamStallError(120_000, 'between_chunks'),
      },
      { kind: 'stall_after_output' },
    ],
    [
      { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) },
      { kind: 'transport_error', code: 'ECONNRESET' },
    ],
    [
      { cause: Object.assign(new Error('x'), { statusCode: 502, url: 'https://example.test' }) },
      { kind: 'provider_error', status: 502 },
    ],
    [{ cause: Object.assign(new Error('gone'), { name: 'AbortError' }) }, { kind: 'aborted' }],
    [{ cause: 'not even an error' }, { kind: 'unknown' }],
  ])('%o is %o', (overrides, expected) => {
    const cause = attemptInterruptionCause(facts(overrides));
    expect(cause).toEqual(expected);
    expect(attemptInterruptionCauseSchema.parse(cause)).toEqual(expected);
  });

  it('never takes a code from outside the whitelists, nor any message or URL', () => {
    const cause = attemptInterruptionCause(
      facts({
        cause: Object.assign(new Error('AKIAFAKESECRET0000000'), {
          code: 'ThrottlingException',
          url: 'https://example.test/secret',
        }),
      })
    );
    expect(cause).toEqual({ kind: 'unknown' });
  });

  it('never hands the store a transport code its closed vocabulary cannot hold', () => {
    // undici's shape, but longer than any code it names: the record stays storable.
    const odd = Object.assign(new Error('x'), { code: `UND_ERR_${'A'.repeat(60)}` });
    expect(attemptInterruptionCause(facts({ cause: odd }))).toEqual({ kind: 'unknown' });
    const timeout = Object.assign(new Error('connect'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    expect(
      attemptInterruptionCause(facts({ cause: new Error('fetch failed', { cause: timeout }) }))
    ).toEqual({ kind: 'transport_error', code: 'UND_ERR_CONNECT_TIMEOUT' });
  });

  it('describes the same branch in the reason and the cause', () => {
    expect(interruptionRecord(facts({ duringCallCancellation: true }))).toEqual({
      reason: 'model attempt cancelled',
      cause: { kind: 'cancelled' },
    });
    expect(interruptionRecord(facts())).toEqual({
      reason: 'model generation interrupted',
      cause: { kind: 'unknown' },
    });
  });
});

describe('the stall windows name the window that applies', () => {
  it('is first_chunk before content, tool_input while an input is open, else between_chunks', () => {
    const windows = createStallWindows({});
    expect(windows.window(false)).toBe('first_chunk');
    windows.observe({ type: 'tool-input-start', toolCallId: 'call-1', toolName: 'fs.write' });
    expect(windows.window(true)).toBe('tool_input');
    windows.observe({
      type: 'tool-input-available',
      toolCallId: 'call-1',
      toolName: 'fs.write',
      input: {},
    });
    expect(windows.window(true)).toBe('between_chunks');
  });
});
