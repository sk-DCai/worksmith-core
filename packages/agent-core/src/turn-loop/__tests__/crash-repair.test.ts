import { describe, expect, it } from 'vitest';
import {
  crashRepairCertainty,
  type InterruptedToolCall,
  isCrashRepairRetryable,
  outcomeUnknownRepairs,
  repairInterruptedToolCalls,
  SETTLED_RESULT_NOT_KEPT,
  TOOL_NOT_STARTED,
  TOOL_NOT_STARTED_GUIDANCE,
  TOOL_OUTCOME_UNKNOWN,
  TOOL_OUTCOME_UNKNOWN_GUIDANCE,
} from '../crash-repair.js';
import { isSafeToRetry } from '../model-dispatch-error.js';

function call(overrides: Partial<InterruptedToolCall> = {}): InterruptedToolCall {
  return {
    toolCallId: 'call-1',
    toolName: 'write_file',
    input: { path: '/tmp/a.txt' },
    callStarted: false,
    outcomeRecorded: false,
    ...overrides,
  };
}

describe('repairInterruptedToolCalls', () => {
  it('classifies a call with no durable call start as NOT_STARTED and lets it replay', () => {
    const { repairs } = repairInterruptedToolCalls([call({ callStarted: false })]);
    expect(repairs).toHaveLength(1);
    expect(repairs[0]?.code).toBe(TOOL_NOT_STARTED);
    expect(repairs[0]?.certainty).toBe('pre_acceptance');
    expect(repairs[0]?.retryable).toBe(true);
    expect(isCrashRepairRetryable(repairs[0] as never)).toBe(true);
    expect(repairs[0]?.guidance).toBe(TOOL_NOT_STARTED_GUIDANCE);
  });

  it('classifies a call WITH a durable call start and no outcome as OUTCOME_UNKNOWN', () => {
    const { repairs } = repairInterruptedToolCalls([call({ callStarted: true })]);
    expect(repairs[0]?.code).toBe(TOOL_OUTCOME_UNKNOWN);
    expect(repairs[0]?.guidance).toBe(TOOL_OUTCOME_UNKNOWN_GUIDANCE);
  });

  it('carries the donor guidance intact — retry only if idempotent, verify or ask', () => {
    expect(TOOL_OUTCOME_UNKNOWN_GUIDANCE).toContain('Its outcome is unknown.');
    expect(TOOL_OUTCOME_UNKNOWN_GUIDANCE).toContain(
      'retry only if the operation is read-only or idempotent'
    );
    expect(TOOL_OUTCOME_UNKNOWN_GUIDANCE).toContain('first verify external state or ask the user');
    expect(TOOL_OUTCOME_UNKNOWN_GUIDANCE).toContain('Do not retry blindly.');
  });

  it('NEVER classifies an unknown outcome as retryable, on either axis', () => {
    const { repairs } = repairInterruptedToolCalls([call({ callStarted: true })]);
    const repair = repairs[0];
    if (repair === undefined) throw new Error('expected a repair');
    expect(repair.certainty).toBe('unknown');
    expect(repair.retryable).toBe(false);
    expect(isCrashRepairRetryable(repair)).toBe(false);
    // Composed with W0b's axis rather than beside it: `unknown` is exactly the
    // value `isSafeToRetry` refuses, and no new certainty value was invented.
    expect(isSafeToRetry(repair.certainty)).toBe(false);
  });

  it('keeps the certainty axis to the two values the codes compose with', () => {
    expect(crashRepairCertainty(TOOL_OUTCOME_UNKNOWN)).toBe('unknown');
    expect(crashRepairCertainty(TOOL_NOT_STARTED)).toBe('pre_acceptance');
  });

  it('never repairs a call whose outcome was durably recorded', () => {
    const result = repairInterruptedToolCalls([
      call({ callStarted: true, outcomeRecorded: true }),
      call({ toolCallId: 'call-2', callStarted: false, outcomeRecorded: true }),
    ]);
    expect(result.repairs).toEqual([]);
  });

  it('rebuilds a settled call whose result was not kept, telling the model not to repeat it (L1-6 D6 F1)', () => {
    const result = repairInterruptedToolCalls([
      call({ toolCallId: 'finished-unkept', callStarted: true, outcomeRecorded: true }),
    ]);
    expect(result.repairs).toEqual([]);
    const [assistant, tool] = result.messages;
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: 'finished-unkept' }],
    });
    expect(tool).toMatchObject({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'finished-unkept',
          output: { type: 'text', value: SETTLED_RESULT_NOT_KEPT },
        },
      ],
    });
    expect(SETTLED_RESULT_NOT_KEPT).toBe(
      "This call finished before the interruption, but its result wasn't kept. Don't repeat it."
    );
  });

  it('rebuilds settled calls from their recorded results beside the unresolved one, in order (L1-6, card v1.3)', () => {
    const result = repairInterruptedToolCalls([
      call({
        toolCallId: 'wrote',
        callStarted: true,
        outcomeRecorded: true,
        recorded: { kind: 'output', value: { ok: true, bytes: 12 } },
      }),
      call({ toolCallId: 'unknown', callStarted: true }),
      call({ toolCallId: 'settled-unkept', callStarted: true, outcomeRecorded: true }),
      call({
        toolCallId: 'said',
        toolName: 'reply',
        callStarted: true,
        outcomeRecorded: true,
        recorded: { kind: 'output', value: 'Sent.' },
      }),
      call({
        toolCallId: 'denied',
        outcomeRecorded: true,
        recorded: { kind: 'error', message: 'The person denied this tool call. It was not run.' },
      }),
    ]);
    // Only the call with no outcome is uncertain; the rest are answers, not repairs.
    expect(result.repairs.map(({ toolCallId, code }) => [toolCallId, code])).toEqual([
      ['unknown', TOOL_OUTCOME_UNKNOWN],
    ]);
    const [assistant, tool] = result.messages;
    expect(
      assistant?.role === 'assistant' && Array.isArray(assistant.content)
        ? assistant.content.map((part) => ('toolCallId' in part ? part.toolCallId : null))
        : null
    ).toEqual(['wrote', 'unknown', 'settled-unkept', 'said', 'denied']);
    expect(
      tool?.role === 'tool'
        ? tool.content.map((part) => (part.type === 'tool-result' ? part.output : null))
        : null
    ).toEqual([
      { type: 'json', value: { ok: true, bytes: 12 } },
      { type: 'error-text', value: TOOL_OUTCOME_UNKNOWN_GUIDANCE },
      { type: 'text', value: SETTLED_RESULT_NOT_KEPT },
      { type: 'text', value: 'Sent.' },
      { type: 'error-text', value: 'The person denied this tool call. It was not run.' },
    ]);
  });

  it('is a no-op on a clean resume — the negative control', () => {
    expect(repairInterruptedToolCalls([])).toEqual({ repairs: [], messages: [] });
  });

  it('emits a provider-valid assistant/tool pair carrying every unresolved call', () => {
    const { messages } = repairInterruptedToolCalls([
      call({ toolCallId: 'call-1', toolName: 'write_file', callStarted: true }),
      call({ toolCallId: 'call-2', toolName: 'read_file', callStarted: false, input: undefined }),
    ]);
    expect(messages).toHaveLength(2);
    const [assistant, tool] = messages;
    expect(assistant?.role).toBe('assistant');
    expect(assistant?.content).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'call-1',
        toolName: 'write_file',
        input: { path: '/tmp/a.txt' },
      },
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'read_file', input: {} },
    ]);
    expect(tool?.role).toBe('tool');
    expect(tool?.content).toEqual([
      {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'write_file',
        output: { type: 'error-text', value: TOOL_OUTCOME_UNKNOWN_GUIDANCE },
      },
      {
        type: 'tool-result',
        toolCallId: 'call-2',
        toolName: 'read_file',
        output: { type: 'error-text', value: TOOL_NOT_STARTED_GUIDANCE },
      },
    ]);
  });

  it('never emits two results for one call id, and any start evidence wins', () => {
    const { repairs, messages } = repairInterruptedToolCalls([
      call({ toolCallId: 'call-1', callStarted: false }),
      call({ toolCallId: 'call-1', callStarted: true }),
    ]);
    expect(repairs).toHaveLength(1);
    expect(repairs[0]?.code).toBe(TOOL_OUTCOME_UNKNOWN);
    expect(messages[1]?.content).toHaveLength(1);
  });

  it('names only the unknown-outcome tools for the user-facing surface', () => {
    const { repairs } = repairInterruptedToolCalls([
      call({ toolCallId: 'call-1', toolName: 'charge_card', callStarted: true }),
      call({ toolCallId: 'call-2', toolName: 'read_file', callStarted: false }),
    ]);
    expect(outcomeUnknownRepairs(repairs).map((repair) => repair.toolName)).toEqual([
      'charge_card',
    ]);
  });
});
