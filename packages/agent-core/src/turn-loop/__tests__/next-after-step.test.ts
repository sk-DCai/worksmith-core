// RD-1: the one rule for what follows a model step, as a table.
//
// Every row names the site it came from (file:line, from
// run-2026-09-24/evidence/RD-1/decision-map.md). Rows where the runner and the
// turn loop disagree today carry the rule's PROPOSED answer and a mark: the
// orchestrator rules on each before RD-2 adopts the rule. The two cross-check
// blocks below feed concrete steps through TODAY's real classifier and
// predicates, so "equal to what both sites do" is checked, not asserted.

import { ASK_USER_TOOL_NAME, REQUEST_FROM_AGENT_TOOL_NAME } from '@worksmith/protocol';
import type { FinishReason } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  type AfterCompletedStep,
  type ApprovalReplayState,
  type DispatchFailure,
  type LiveStepState,
  type MessageSeal,
  type NextAfterStep,
  nextAfterStep,
  type StepToolCalls,
} from '../next-after-step.js';
import { modelStepCount, toolFailureLimitReached, toolStepOutcome } from '../tool-step-outcome.js';
import { hasErroredToolCalls, liveToolStepHasFailure } from '../turn-checkpoint.js';
import type { TurnGuards } from '../turn-guards.js';
import { classifyCompletedStep } from '../turn-step-outcome.js';
import { liveStepYieldsTurnToUser, stepYieldsTurnToUser } from '../turn-yield.js';
import type { ModelStepResult, StepSnapshot, SuspensionInfo } from '../types.js';

type Mark = 'agrees' | 'NEEDS RULING' | 'unreachable today';

const live = (overrides: Partial<LiveStepState> = {}): LiveStepState => ({
  kind: 'live-step',
  finishReason: 'tool-calls',
  suspension: null,
  toolCalls: 'all-succeeded',
  callsYieldingTool: false,
  toolFailureLimitReached: false,
  atStepLimit: false,
  contentGuard: null,
  judgedNoProgress: false,
  resumeYieldSettled: false,
  cancelRequested: false,
  ...overrides,
});

const replay = (overrides: Partial<ApprovalReplayState> = {}): ApprovalReplayState => ({
  kind: 'approval-replay',
  suspension: null,
  toolCalls: 'all-succeeded',
  toolFailureLimitReached: false,
  atStepLimit: false,
  judgedNoProgress: false,
  resumeYieldSettled: false,
  cancelRequested: false,
  ...overrides,
});

const failed = (failure: DispatchFailure, cancelRequested = false) =>
  ({ kind: 'dispatch-failed', failure, cancelRequested }) as const;

const CONTINUE = { next: 'continue', seal: 'open' } as const;

describe('nextAfterStep: the table', () => {
  const rows: ReadonlyArray<{
    readonly site: string;
    readonly mark: Mark;
    readonly state: Parameters<typeof nextAfterStep>[0];
    readonly next: NextAfterStep;
  }> = [
    // Live steps.
    {
      site: 'loop run-agent-turn.ts:855-857; runner :902-906 leaves it open',
      mark: 'agrees',
      state: live(),
      next: CONTINUE,
    },
    {
      site: 'loop turn-step-outcome.ts:23,72-73; runner :890 seals error',
      mark: 'agrees',
      state: live({ toolCalls: 'unresolved' }),
      next: { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' },
    },
    {
      site: 'no calls on a tool-calls finish: turn-checkpoint.ts:265-269 in both',
      mark: 'agrees',
      state: live({ toolCalls: 'none' }),
      next: { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' },
    },
    {
      site: 'a settled error is feedback: turn-checkpoint.ts:264; loop continues',
      mark: 'agrees',
      state: live({ toolCalls: 'some-failed', callsYieldingTool: true }),
      next: CONTINUE,
    },
    {
      site: 'live yield: turn-yield.ts:114-124; runner :883,911 seals stop; loop :35-41',
      mark: 'agrees',
      state: live({ callsYieldingTool: true }),
      next: { next: 'yield', seal: 'stop' },
    },
    {
      site: 'a yield ignores the step limit: runner :895; loop :855',
      mark: 'agrees',
      state: live({ callsYieldingTool: true, atStepLimit: true }),
      next: { next: 'yield', seal: 'stop' },
    },
    {
      site: 'approval raised by the step: runner :875-877,970; loop :726-727,838-847',
      mark: 'agrees',
      state: live({ suspension: 'approval', toolCalls: 'unresolved' }),
      next: { next: 'suspend', suspension: 'approval', seal: 'open' },
    },
    {
      site: 'F-62 deferred sibling, no dispatch: runner :521-531',
      mark: 'agrees',
      state: live({ suspension: 'approval', toolCalls: 'none' }),
      next: { next: 'suspend', suspension: 'approval', seal: 'open' },
    },
    {
      site: 'suspension beats a failing finish: turn-step-outcome.ts:74-75',
      mark: 'agrees',
      state: live({ suspension: 'approval', finishReason: 'length' }),
      next: { next: 'suspend', suspension: 'approval', seal: 'provider' },
    },
    {
      site: 'normal answer: loop :859-866; the provider finish seals',
      mark: 'agrees',
      state: live({ finishReason: 'stop', toolCalls: 'none' }),
      next: { next: 'complete', seal: 'provider' },
    },
    {
      site: 'finishReasonError: turn-checkpoint.ts:227-243',
      mark: 'agrees',
      state: live({ finishReason: 'length', toolCalls: 'none' }),
      next: { next: 'fail', error: 'output_limit_exceeded', seal: 'provider' },
    },
    {
      site: 'finishReasonError: turn-checkpoint.ts:236-237',
      mark: 'agrees',
      state: live({ finishReason: 'content-filter', toolCalls: 'none' }),
      next: { next: 'fail', error: 'content_filtered', seal: 'provider' },
    },
    {
      site: 'finishReasonError default: turn-checkpoint.ts:238-241',
      mark: 'agrees',
      state: live({ finishReason: 'other', toolCalls: 'none' }),
      next: { next: 'fail', error: 'model_stream_failed', seal: 'provider' },
    },
    {
      site: 'three failures: runner :894 seals error; loop turn-guards.ts:136-138',
      mark: 'agrees',
      state: live({ toolCalls: 'all-failed', toolFailureLimitReached: true }),
      next: { next: 'fail', error: 'tool_failures_exceeded', seal: 'error' },
    },
    {
      site: 'three failures then an answer: loop turn-guards.ts:136; runner :903 skips',
      mark: 'agrees',
      state: live({ finishReason: 'stop', toolCalls: 'none', toolFailureLimitReached: true }),
      next: { next: 'fail', error: 'tool_failures_exceeded', seal: 'provider' },
    },
    {
      site: 'guard beats the finish: turn-guards.ts:161; turn-step-outcome.ts:76-78',
      mark: 'agrees',
      state: live({
        finishReason: 'length',
        toolCalls: 'none',
        contentGuard: 'empty_responses_exceeded',
      }),
      next: { next: 'fail', error: 'empty_responses_exceeded', seal: 'provider' },
    },
    {
      site: 'step limit: runner :895-898 seals error; loop :293-294 parks (RT-3)',
      mark: 'agrees',
      state: live({ atStepLimit: true }),
      next: { next: 'pause-at-step-limit', seal: 'error' },
    },
    {
      site: 'judge at the step limit: turn-step-outcome.ts:57-61; runner seals for the limit',
      mark: 'agrees',
      state: live({ atStepLimit: true, judgedNoProgress: true }),
      next: { next: 'fail', error: 'no_progress_judged', seal: 'error' },
    },
    {
      site: 'judge only on a continuing step: turn-step-outcome.ts:59',
      mark: 'agrees',
      state: live({ finishReason: 'stop', toolCalls: 'none', judgedNoProgress: true }),
      next: { next: 'complete', seal: 'provider' },
    },
    {
      site: 'cancel after commit: loop :836-837; a failure is returned first (:835)',
      mark: 'agrees',
      state: live({ cancelRequested: true }),
      next: { next: 'cancelled', after: CONTINUE },
    },
    {
      site: 'a failing step keeps its failure under cancel: loop :835',
      mark: 'agrees',
      state: live({ toolCalls: 'unresolved', cancelRequested: true }),
      next: { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' },
    },
    {
      site: 'loop-only stop-yield branch: turn-step-outcome.ts:42 (dead with the real runner)',
      mark: 'agrees',
      state: live({ finishReason: 'stop', toolCalls: 'none', resumeYieldSettled: true }),
      next: { next: 'yield', seal: 'provider' },
    },
    // Differences: the rule's proposed answer.
    {
      site: 'D1 repetition on a tool step: loop fails; runner leaves the message open',
      mark: 'NEEDS RULING',
      state: live({ contentGuard: 'repetition_detected' }),
      next: { next: 'fail', error: 'repetition_detected', seal: 'error' },
    },
    {
      site: 'D1 judge on a tool step: loop fails; runner leaves the message open',
      mark: 'NEEDS RULING',
      state: live({ judgedNoProgress: true }),
      next: { next: 'fail', error: 'no_progress_judged', seal: 'error' },
    },
    {
      site: 'D3 port suspension on a yielding step: loop suspends; runner sealed stop',
      mark: 'unreachable today',
      state: live({ suspension: 'user_input', callsYieldingTool: true }),
      next: { next: 'suspend', suspension: 'user_input', seal: 'open' },
    },
    {
      site: 'D4 yield with the failure budget spent: loop yields; runner seals error',
      mark: 'unreachable today',
      state: live({ callsYieldingTool: true, toolFailureLimitReached: true }),
      next: { next: 'yield', seal: 'stop' },
    },
    // Approval replays.
    {
      site: 'replay settles, no yield: runner :861-869; loop :855-857',
      mark: 'agrees',
      state: replay(),
      next: CONTINUE,
    },
    {
      site: 'replay yield: runner :881-882 seals stop; loop :38-39,313-314,730',
      mark: 'agrees',
      state: replay({ resumeYieldSettled: true }),
      next: { next: 'yield', seal: 'stop' },
    },
    {
      site: 'replay with nothing settled: runner :890-892; loop :23',
      mark: 'agrees',
      state: replay({ toolCalls: 'none' }),
      next: { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' },
    },
    {
      site: 'replay spends the failure budget: runner :894; turn-guards.ts:136',
      mark: 'agrees',
      state: replay({ toolCalls: 'all-failed', toolFailureLimitReached: true }),
      next: { next: 'fail', error: 'tool_failures_exceeded', seal: 'error' },
    },
    {
      site: 'replay at the step limit: runner :895-898; loop :293',
      mark: 'agrees',
      state: replay({ atStepLimit: true }),
      next: { next: 'pause-at-step-limit', seal: 'error' },
    },
    {
      site: 'D1 judge on a replay: loop fails; runner leaves the message open',
      mark: 'NEEDS RULING',
      state: replay({ judgedNoProgress: true }),
      next: { next: 'fail', error: 'no_progress_judged', seal: 'error' },
    },
    // Failed dispatches: the loop's catch, run-agent-turn.ts:424-534.
    {
      site: 'fragment limit before cancel: loop :427-439',
      mark: 'agrees',
      state: failed({ cause: 'usage-fragment-limit' }, true),
      next: { next: 'fail', error: 'model_usage_fragment_limit' },
    },
    {
      site: 'cancel during the call: loop :440,503',
      mark: 'agrees',
      state: failed({ cause: 'stall', turnError: 'model_stream_failed' }, true),
      next: { next: 'cancelled' },
    },
    {
      site: 'interrupted delivery: loop :504',
      mark: 'agrees',
      state: failed({ cause: 'interrupted-delivery' }),
      next: { next: 'uncertain' },
    },
    {
      site: 'ambiguous effect: loop :505-518',
      mark: 'agrees',
      state: failed({ cause: 'ambiguous-effect' }),
      next: { next: 'suspend', suspension: 'ambiguous_effect' },
    },
    {
      site: 'tool lifecycle or conflict: loop :519-524',
      mark: 'agrees',
      state: failed({ cause: 'tool-lifecycle' }),
      next: { next: 'fail', error: 'tool_lifecycle_failed' },
    },
    {
      site: 'stall off a resend-safe route: loop :482-492,527; failed-dispatch.ts:78',
      mark: 'agrees',
      state: failed({ cause: 'stall', turnError: 'model_stream_failed' }),
      next: { next: 'fail', error: 'model_stream_failed' },
    },
    {
      site: 'stall after a tool call started: failed-dispatch.ts:79; loop :527',
      mark: 'agrees',
      state: failed({ cause: 'stall', turnError: 'model_outcome_unknown' }),
      next: { next: 'uncertain' },
    },
    {
      site: 'stall before any tool call: failed-dispatch.ts:79; loop :527',
      mark: 'agrees',
      state: failed({ cause: 'stall', turnError: 'model_unreachable' }),
      next: { next: 'fail', error: 'model_unreachable' },
    },
    {
      site: 'spend refusal: loop :532-534',
      mark: 'agrees',
      state: failed({ cause: 'spend-refused', turnError: 'spend_ceiling_reached' }),
      next: { next: 'fail', error: 'spend_ceiling_reached' },
    },
    {
      site: 'everything else goes to the recovery policy: loop :535-689',
      mark: 'agrees',
      state: failed({ cause: 'other' }),
      next: { next: 'recover' },
    },
  ];

  it.each(rows)('$site [$mark]', ({ state, next }) => {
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
  /** Where today's runner seal differs from the rule's proposed one. */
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

describe('D2: the approval-replay yield (NEEDS RULING)', () => {
  // An approved, gated request_from_agent whose ask now waits: before the
  // replay no result exists, and turn-yield.ts:248 will not arm on an approval
  // alone for this tool, so the loop's pre-dispatch arm (run-agent-turn.ts:313)
  // is false while the post-replay reading is true.
  const replayed = stepResult('tool-calls', { toolCalls: [read('r')], toolResults: [done('r')] });

  it('today the loop continues past it, because it also needs the pre-dispatch arm', async () => {
    const { yieldedToUser } = await classifyCompletedStep({
      stepResult: { ...replayed, approvalReplay: true },
      steps: [replayed.step],
      pendingSuspension: null,
      resumeYieldSettled: false, // armed (false) && settled (true), run-agent-turn.ts:730
      modelId: 'test-model',
      turnGuards: { observe: () => null },
    });
    expect(yieldedToUser).toBe(false);
  });

  it('while the runner seals the message with stop from the settled reading alone', () => {
    // ai-sdk-model-step-runner.ts:881-882: `resumeYieldsTurnToUser` after the replay.
    expect(nextAfterStep(replay({ resumeYieldSettled: true }))).toEqual({
      next: 'yield',
      seal: 'stop',
    });
  });
});
