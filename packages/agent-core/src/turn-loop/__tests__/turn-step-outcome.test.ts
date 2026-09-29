import { ASK_USER_TOOL_NAME } from '@worksmith/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { TurnGuardTrip } from '../turn-guards.js';
import { classifyCompletedStep } from '../turn-step-outcome.js';
import type { ModelStepResult } from '../types.js';

function result(overrides: Partial<ModelStepResult> = {}): ModelStepResult {
  return {
    uiMessages: [],
    responseMessages: [],
    step: { text: 'Finished.' },
    finishReason: 'stop',
    ...overrides,
  };
}

function toolResult(toolName = 'fs.read'): ModelStepResult {
  return result({
    finishReason: 'tool-calls',
    step: {
      toolCalls: [{ toolCallId: 'call-1', toolName }],
      toolResults: [{ toolCallId: 'call-1', toolName, output: { ok: true } }],
    },
  });
}

async function classify(
  stepResult: ModelStepResult,
  overrides: Partial<Parameters<typeof classifyCompletedStep>[0]> = {},
  trip: TurnGuardTrip | null = null
) {
  const observe = vi.fn(() => trip);
  const steps = [stepResult.step];
  const outcome = await classifyCompletedStep({
    stepResult,
    steps,
    pendingSuspension: null,
    resumeYieldSettled: false,
    modelId: 'test-model',
    turnGuards: { observe },
    ...overrides,
  });
  return { outcome, observe, steps };
}

describe('completed-step outcome classification', () => {
  it.each([
    ['error', 'model_stream_failed'],
    ['other', 'model_stream_failed'],
    ['length', 'output_limit_exceeded'],
    ['content-filter', 'content_filtered'],
  ] as const)('classifies %s before the caller commits a checkpoint', async (finishReason, kind) => {
    const step = result({ finishReason });
    const { outcome, observe, steps } = await classify(step);
    expect(outcome.durableStepError?.kind).toBe(kind);
    expect(observe).toHaveBeenCalledExactlyOnceWith(step, `test-model|${finishReason}`, steps);
  });

  it('leaves a normal stop successful after one guard observation', async () => {
    const { outcome, observe } = await classify(result());
    expect(outcome).toEqual({ yieldedToUser: false, guardTrip: null, durableStepError: undefined });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('does not consult guards for an unresolved tool call', async () => {
    const { outcome, observe } = await classify(
      result({ finishReason: 'tool-calls', step: { toolCalls: [{ toolCallId: 'missing' }] } })
    );
    expect(outcome.durableStepError?.kind).toBe('tool_calls_unresolved');
    expect(observe).not.toHaveBeenCalled();
  });

  it('lets a healthy ask_user yield without consulting guards', async () => {
    const { outcome, observe } = await classify(toolResult(ASK_USER_TOOL_NAME));
    expect(outcome).toEqual({ yieldedToUser: true, guardTrip: null, durableStepError: undefined });
    expect(observe).not.toHaveBeenCalled();
  });

  it('lets suspension take precedence over a yielding tool', async () => {
    const { outcome, observe } = await classify(toolResult(ASK_USER_TOOL_NAME), {
      pendingSuspension: { kind: 'approval', toolName: ASK_USER_TOOL_NAME, toolCallId: 'call-1' },
    });
    expect(outcome).toEqual({ yieldedToUser: false, guardTrip: null, durableStepError: undefined });
    expect(observe).not.toHaveBeenCalled();
  });

  it('uses the settled history signal instead of the current tool name for approval replay', async () => {
    const { outcome, observe } = await classify(result({ ...toolResult(), approvalReplay: true }), {
      resumeYieldSettled: true,
    });
    expect(outcome.yieldedToUser).toBe(true);
    expect(outcome.durableStepError).toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
  });

  // RT-3: the step limit is no longer a durable step error, so a completed
  // tool step commits normally and a guard trip keeps its own kind.
  it('commits a healthy tool step without a durable error', async () => {
    const { outcome } = await classify(toolResult());
    expect(outcome.durableStepError).toBeUndefined();
  });

  it.each([
    'repetition_detected',
    'tool_failures_exceeded',
  ] as const)('keeps a %s guard trip as the step error', async (kind) => {
    const trip = { kind, reasonCode: 'test-guard' };
    const { outcome, observe } = await classify(toolResult(), {}, trip);
    expect(outcome.guardTrip).toBe(trip);
    expect(outcome.durableStepError?.kind).toBe(kind);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('preserves guard failure precedence over the provider finish reason', async () => {
    const { outcome } = await classify(
      result({ finishReason: 'length' }),
      {},
      {
        kind: 'empty_responses_exceeded',
        reasonCode: 'empty-response',
      }
    );
    expect(outcome.durableStepError?.kind).toBe('empty_responses_exceeded');
  });

  describe('the progress judgement (JEV-DECIDE-1)', () => {
    const judged = {
      kind: 'no_progress_judged' as const,
      reasonCode: 'judged_no_progress_at_step_limit',
    };

    it('ends a continuing step the judge found stuck', async () => {
      const judgeProgress = vi.fn(async () => judged);
      const { outcome } = await classify(toolResult(), {
        turnGuards: { observe: () => null, judgeProgress },
      });
      expect(judgeProgress).toHaveBeenCalledOnce();
      expect(outcome.guardTrip).toBe(judged);
      expect(outcome.durableStepError?.kind).toBe('no_progress_judged');
    });

    it('leaves a continuing step alone when the judge does not stop it', async () => {
      const { outcome } = await classify(toolResult(), {
        turnGuards: { observe: () => null, judgeProgress: async () => null },
      });
      expect(outcome).toEqual({
        yieldedToUser: false,
        guardTrip: null,
        durableStepError: undefined,
      });
    });

    it('never asks for a step that ends the turn, yields, or already tripped a guard', async () => {
      const judgeProgress = vi.fn(async () => judged);
      const trip = { kind: 'repetition_detected' as const, reasonCode: 'test-guard' };
      await classify(result(), { turnGuards: { observe: () => null, judgeProgress } });
      await classify(toolResult(ASK_USER_TOOL_NAME), {
        turnGuards: { observe: () => null, judgeProgress },
      });
      const { outcome } = await classify(toolResult(), {
        turnGuards: { observe: () => trip, judgeProgress },
      });
      expect(judgeProgress).not.toHaveBeenCalled();
      expect(outcome.guardTrip).toBe(trip);
    });
  });
});
