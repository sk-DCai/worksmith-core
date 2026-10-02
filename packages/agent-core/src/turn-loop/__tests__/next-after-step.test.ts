// RD-1: the one rule for what follows a model step, as a table.
//
// The table lives in next-after-step-table.ts, which RD-2's adoption test reads
// too. Every row names the site it came from (file:line, from
// run-2026-09-24/evidence/RD-1/decision-map.md). Rows where the runner and the
// turn loop differed carry their ruling (CL-1132: the seal follows the loop's
// final decision, and the loop yields on the post-replay reading alone) or say
// why they cannot arise. The two cross-check
// blocks below feed concrete steps through TODAY's real classifier and
// predicates, so "equal to what both sites do" is checked, not asserted.

import { ASK_USER_TOOL_NAME, REQUEST_FROM_AGENT_TOOL_NAME } from '@worksmith/protocol';
import type { FinishReason, ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { decideCompletedStep } from '../loop-step-decision.js';
import {
  type AfterCompletedStep,
  type LiveStepState,
  type MessageSeal,
  nextAfterStep,
  type StepToolCalls,
  stepDisposition,
} from '../next-after-step.js';
import { runnerStepState } from '../runner-step-state.js';
import { modelStepCount, toolFailureLimitReached, toolStepOutcome } from '../tool-step-outcome.js';
import { hasErroredToolCalls, liveToolStepHasFailure } from '../turn-checkpoint.js';
import type { TurnGuards } from '../turn-guards.js';
import { classifyCompletedStep } from '../turn-step-outcome.js';
import {
  liveStepYieldsTurnToUser,
  resumeYieldsTurnToUser,
  stepYieldsTurnToUser,
} from '../turn-yield.js';
import type { ModelStepResult, StepSnapshot, SuspensionInfo } from '../types.js';
import { live, STEP_RULE_TABLE } from './next-after-step-table.js';

describe('nextAfterStep: the table', () => {
  it.each(STEP_RULE_TABLE)('$site [$mark]', ({ state, next }) => {
    expect(nextAfterStep(state)).toEqual(next);
  });
});

// ── Cross-checks against today's code ──────────────────────────────────────

const read = (id: string, toolName = 'fs.read') => ({ toolCallId: id, toolName, input: {} });
const done = (id: string, toolName = 'fs.read', output: unknown = { ok: true }) => ({
  toolCallId: id,
  toolName,
  output,
});
const broke = (id: string, toolName = 'fs.read') => ({
  type: 'tool-error',
  toolCallId: id,
  toolName,
  error: 'failed',
});

function stepResult(
  finishReason: FinishReason,
  step: StepSnapshot,
  suspension?: SuspensionInfo
): ModelStepResult {
  return {
    uiMessages: [],
    responseMessages: [],
    step,
    finishReason,
    ...(suspension ? { suspension } : {}),
  };
}

const failedStep: StepSnapshot = { toolCalls: [read('f')], toolResults: [broke('f')] };
const STEP_LIMIT = 4;

interface Case {
  readonly name: string;
  readonly result: ModelStepResult;
  readonly prior?: readonly StepSnapshot[];
  readonly contentGuard?: LiveStepState['contentGuard'];
  readonly judged?: boolean;
  readonly cancel?: boolean;
  readonly port?: SuspensionInfo;
  /** Where the runner's own seal differs from the rule's: it cannot see the guards, the judge or the port. */
  readonly runnerDiffers?: MessageSeal;
}

function toolCallsFact(step: StepSnapshot): StepToolCalls {
  const outcome = toolStepOutcome(step);
  switch (outcome) {
    case 'failed':
      return 'all-failed';
    case 'resolved':
      return hasErroredToolCalls(step) ? 'some-failed' : 'all-succeeded';
    default:
      return outcome;
  }
}

/** The facts a caller derives from a live step, with today's helpers. */
function liveFacts(c: Case): { readonly state: LiveStepState; readonly steps: StepSnapshot[] } {
  const steps = [...(c.prior ?? []), c.result.step];
  return {
    steps,
    state: live({
      finishReason: c.result.finishReason,
      suspension: (c.port ?? c.result.suspension)?.kind ?? null,
      toolCalls: toolCallsFact(c.result.step),
      callsYieldingTool: stepYieldsTurnToUser(c.result.step),
      toolFailureLimitReached: toolFailureLimitReached(steps),
      atStepLimit: modelStepCount(steps) >= STEP_LIMIT,
      contentGuard: c.contentGuard ?? null,
      judgedNoProgress: c.judged ?? false,
      cancelRequested: c.cancel ?? false,
    }),
  };
}

function summary(next: AfterCompletedStep): string {
  switch (next.next) {
    case 'fail':
      return `fail:${next.error}`;
    case 'suspend':
      return `suspend:${next.suspension}`;
    default:
      return next.next;
  }
}

/** The loop today: the real classifier, then run-agent-turn.ts:835-858 and 288-294. */
async function loopToday(c: Case, steps: readonly StepSnapshot[]): Promise<string> {
  const pending = c.port ?? c.result.suspension ?? null;
  const guards: TurnGuards = {
    // turn-guards.ts:135-163, with the stateful content guards' verdict given.
    observe: (_step, _signature, observed = []) =>
      toolFailureLimitReached(observed)
        ? { kind: 'tool_failures_exceeded', reasonCode: 'test' }
        : c.contentGuard
          ? { kind: c.contentGuard, reasonCode: 'test' }
          : null,
    judgeProgress: async () =>
      c.judged ? { kind: 'no_progress_judged', reasonCode: 'test' } : null,
  };
  const { yieldedToUser, durableStepError } = await classifyCompletedStep({
    stepResult: c.result,
    steps,
    pendingSuspension: pending,
    resumeYieldSettled: false,
    modelId: 'test-model',
    turnGuards: guards,
  });
  if (durableStepError) return `fail:${durableStepError.kind}`;
  if (c.cancel) return 'cancelled';
  if (pending) return `suspend:${pending.kind}`;
  if (c.result.finishReason === 'tool-calls' && !yieldedToUser) {
    return modelStepCount(steps) >= STEP_LIMIT ? 'pause-at-step-limit' : 'continue';
  }
  return yieldedToUser ? 'yield' : 'complete';
}

/** The runner today: ai-sdk-model-step-runner.ts:875-913 over a live step. */
function runnerSealToday(c: Case, steps: readonly StepSnapshot[]): MessageSeal {
  // Any provider finish but tool-calls already closed the message
  // (run-lifecycle-normalizer.ts:152-162), so the runner's seal is skipped (:903).
  if (c.result.finishReason !== 'tool-calls') return 'provider';
  const approval = c.result.suspension;
  const yielded = liveStepYieldsTurnToUser(c.result);
  const terminalToolFailure =
    approval === undefined &&
    (liveToolStepHasFailure(c.result) ||
      toolFailureLimitReached(steps) ||
      (!yielded && modelStepCount(steps) >= STEP_LIMIT));
  if (approval !== undefined) return 'open';
  if (terminalToolFailure) return 'error';
  return yielded ? 'stop' : 'open';
}

function seal(next: AfterCompletedStep): MessageSeal {
  return next.next === 'cancelled' ? next.after.seal : next.seal;
}

const cases: readonly Case[] = [
  { name: 'a plain answer', result: stepResult('stop', { text: 'Booked for Tuesday.' }) },
  {
    name: 'a settled tool step',
    result: stepResult('tool-calls', { toolCalls: [read('a')], toolResults: [done('a')] }),
  },
  { name: 'an unresolved call', result: stepResult('tool-calls', { toolCalls: [read('a')] }) },
  { name: 'a tool-calls finish with no calls', result: stepResult('tool-calls', {}) },
  {
    name: 'a healthy ask_user',
    result: stepResult('tool-calls', {
      toolCalls: [read('q', ASK_USER_TOOL_NAME)],
      toolResults: [done('q', ASK_USER_TOOL_NAME)],
    }),
  },
  {
    name: 'a colleague request that waits',
    result: stepResult('tool-calls', {
      toolCalls: [read('r', REQUEST_FROM_AGENT_TOOL_NAME)],
      toolResults: [done('r', REQUEST_FROM_AGENT_TOOL_NAME, { waiting: true })],
    }),
  },
  {
    name: 'a colleague request that was refused',
    result: stepResult('tool-calls', {
      toolCalls: [read('r', REQUEST_FROM_AGENT_TOOL_NAME)],
      toolResults: [done('r', REQUEST_FROM_AGENT_TOOL_NAME, { waiting: false })],
    }),
  },
  {
    name: 'ask_user beside a failed companion',
    result: stepResult('tool-calls', {
      toolCalls: [read('q', ASK_USER_TOOL_NAME), read('b')],
      toolResults: [done('q', ASK_USER_TOOL_NAME), broke('b')],
    }),
  },
  {
    name: 'an approval request',
    result: stepResult(
      'tool-calls',
      { toolCalls: [read('w', 'fs.write')] },
      { kind: 'approval', toolName: 'fs.write', toolCallId: 'w', approvalId: 'ap-1' }
    ),
  },
  { name: 'a length finish', result: stepResult('length', { text: 'The invoice total is' }) },
  { name: 'a content-filter finish', result: stepResult('content-filter', {}) },
  { name: 'an error finish', result: stepResult('error', {}) },
  {
    name: 'the third failed tool step in a row',
    prior: [failedStep, failedStep],
    result: stepResult('tool-calls', failedStep),
  },
  {
    name: 'an answer after three failed tool steps',
    prior: [failedStep, failedStep, failedStep],
    result: stepResult('stop', { text: 'I could not open the bookings file.' }),
  },
  {
    name: 'a tool step at the step limit',
    prior: [{ text: 'one' }, { text: 'two' }, { text: 'three' }],
    result: stepResult('tool-calls', { toolCalls: [read('a')], toolResults: [done('a')] }),
  },
  {
    name: 'ask_user at the step limit',
    prior: [{ text: 'one' }, { text: 'two' }, { text: 'three' }],
    result: stepResult('tool-calls', {
      toolCalls: [read('q', ASK_USER_TOOL_NAME)],
      toolResults: [done('q', ASK_USER_TOOL_NAME)],
    }),
  },
  {
    name: 'an empty answer',
    result: stepResult('stop', { text: '' }),
    contentGuard: 'empty_responses_exceeded',
  },
  {
    name: 'a cancelled tool step',
    result: stepResult('tool-calls', { toolCalls: [read('a')], toolResults: [done('a')] }),
    cancel: true,
  },
  {
    name: 'D1: a repeated tool step',
    result: stepResult('tool-calls', { toolCalls: [read('a')], toolResults: [done('a')] }),
    contentGuard: 'repetition_detected',
    runnerDiffers: 'open',
  },
  {
    name: 'D1: a tool step the judge stops',
    result: stepResult('tool-calls', { toolCalls: [read('a')], toolResults: [done('a')] }),
    judged: true,
    runnerDiffers: 'open',
  },
  {
    name: 'D3: a port suspension over a healthy ask_user',
    result: stepResult('tool-calls', {
      toolCalls: [read('q', ASK_USER_TOOL_NAME)],
      toolResults: [done('q', ASK_USER_TOOL_NAME)],
    }),
    port: { kind: 'user_input', toolName: ASK_USER_TOOL_NAME, toolCallId: 'q' },
    runnerDiffers: 'stop',
  },
];

describe('nextAfterStep agrees with the turn loop today (real classifier)', () => {
  it.each(cases)('$name', async (c) => {
    const { state, steps } = liveFacts(c);
    expect(summary(nextAfterStep(state))).toBe(await loopToday(c, steps));
  });
});

describe("nextAfterStep agrees with the runner's seal today (real predicates)", () => {
  it.each(cases)('$name', (c) => {
    const { state, steps } = liveFacts(c);
    const today = runnerSealToday(c, steps);
    // A marked difference pins today's runner answer, so adopting the rule is a visible change.
    expect(today).toBe(c.runnerDiffers ?? seal(nextAfterStep(state)));
  });
});

describe('D2: the approval-replay yield (ruled, CL-1132)', () => {
  // An approved, gated request_from_agent whose ask now waits: before the
  // replay no result exists, and turn-yield.ts:248 will not arm on an approval
  // alone for this tool, so only the post-replay reading sees the yield.
  // RUN-END-1 removed the loop's pre-dispatch arm: both layers read the history
  // after the replay, and both now ask the rule (RD-2).
  const ask = { toolCallId: 'r', toolName: REQUEST_FROM_AGENT_TOOL_NAME, input: {} };
  const replayed = stepResult('tool-calls', {
    toolCalls: [ask],
    toolResults: [done('r', REQUEST_FROM_AGENT_TOOL_NAME, { waiting: true })],
  });
  const history: ModelMessage[] = [
    { role: 'user', content: 'Ask Ops whether the Tuesday crew can take the Harbour Cafe.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', ...ask },
        { type: 'tool-approval-request', approvalId: 'approval-r', toolCallId: 'r' },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool-approval-response', approvalId: 'approval-r', approved: true },
        {
          type: 'tool-result',
          toolCallId: 'r',
          toolName: REQUEST_FROM_AGENT_TOOL_NAME,
          output: { type: 'json', value: { waiting: true } },
        },
      ],
    },
  ];

  it('the loop yields on the post-replay reading alone', async () => {
    const { next } = await decideCompletedStep({
      stepResult: { ...replayed, approvalReplay: true },
      steps: [replayed.step],
      pendingSuspension: null,
      resumeYieldSettled: resumeYieldsTurnToUser(history),
      stepLimit: STEP_LIMIT,
      modelId: 'test-model',
      turnGuards: { observe: () => null },
    });
    expect(next).toEqual({ next: 'yield', seal: 'stop' });
  });

  it('and the runner seals the message with stop from the same reading', () => {
    const state = runnerStepState({
      replay: true,
      step: replayed.step,
      finishReason: 'tool-calls',
      approvalSuspension: undefined,
      observedSteps: [replayed.step],
      maxSteps: STEP_LIMIT,
      messages: history,
    });
    expect(stepDisposition(state)).toEqual({ next: 'yield', seal: 'stop' });
  });
});
