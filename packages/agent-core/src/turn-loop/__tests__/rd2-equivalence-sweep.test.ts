// RD-2's equivalence sweep: main's decision code beside the adapters that
// replaced it, over a generated space of steps.
//
// The oracles are main's code at 720716cc: the runner's seal
// (ai-sdk-model-step-runner.ts:866-918, copied below with only its inputs
// named) and the loop's classification (`classifyCompletedStep`, imported
// unchanged, then `stepEnding` and run-agent-turn.ts:833-855, the branch after
// the commit). Each generated step goes through both, and they must agree on
// the seal, the checkpoint's ending, the turn's next move, the guard trip, and
// every guard and judge call with its arguments. The facts come from concrete
// step snapshots through the real helpers, so the sweep also shows which rule
// states can arise at all. CL-1686: this file goes with classifyCompletedStep
// in the PR's last commit; its log stays in evidence/RD-2 as the proof.

import { ASK_USER_TOOL_NAME, REQUEST_FROM_AGENT_TOOL_NAME } from '@worksmith/protocol';
import type { FinishReason, ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { decideCompletedStep, stepEndingOf } from '../loop-step-decision.js';
import { type StepDisposition, stepDisposition } from '../next-after-step.js';
import { runnerStepState } from '../runner-step-state.js';
import {
  isToolError,
  modelStepCount,
  stepToolResults,
  toolFailureLimitReached,
} from '../tool-step-outcome.js';
import { liveToolStepHasFailure } from '../turn-checkpoint.js';
import type { TurnGuards, TurnGuardTrip } from '../turn-guards.js';
import { type StepEnding, stepEnding } from '../turn-outcomes.js';
import { classifyCompletedStep } from '../turn-step-outcome.js';
import { liveStepYieldsTurnToUser, resumeYieldsTurnToUser } from '../turn-yield.js';
import type { ModelStepResult, StepSnapshot, SuspensionInfo } from '../types.js';

// ── The generated space ─────────────────────────────────────────────────────

interface Call {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Record<string, string>;
}

const call = (id: string, toolName = 'check_booking'): Call => ({
  toolCallId: id,
  toolName,
  input: { customer: 'Harbour Cafe' },
});
const done = (id: string, toolName = 'check_booking', output: unknown = { ok: true }) => ({
  toolCallId: id,
  toolName,
  output,
});
const broke = (id: string, toolName = 'check_booking') => ({
  type: 'tool-error',
  toolCallId: id,
  toolName,
  error: 'booking calendar unavailable',
});

const ASK = ASK_USER_TOOL_NAME;
const REQUEST = REQUEST_FROM_AGENT_TOOL_NAME;

/** Every shape a step's own calls can take, with and without a yielding call. */
const SHAPES: Readonly<Record<string, StepSnapshot>> = {
  answer: { text: 'The Harbour Cafe is booked for Tuesday at 09:00.' },
  empty: {},
  unresolved: { toolCalls: [call('a')] },
  'unresolved ask': { toolCalls: [call('q', ASK)] },
  'all failed': { toolCalls: [call('f')], toolResults: [broke('f')] },
  'failed ask': { toolCalls: [call('q', ASK)], toolResults: [broke('q', ASK)] },
  'some failed': { toolCalls: [call('a'), call('b')], toolResults: [done('a'), broke('b')] },
  'ask beside a failure': {
    toolCalls: [call('q', ASK), call('b')],
    toolResults: [done('q', ASK), broke('b')],
  },
  settled: { toolCalls: [call('a')], toolResults: [done('a')] },
  ask: { toolCalls: [call('q', ASK)], toolResults: [done('q', ASK)] },
  'ask beside a settled call': {
    toolCalls: [call('q', ASK), call('a')],
    toolResults: [done('q', ASK), done('a')],
  },
  'request that waits': {
    toolCalls: [call('r', REQUEST)],
    toolResults: [done('r', REQUEST, { waiting: true })],
  },
  'request refused': {
    toolCalls: [call('r', REQUEST)],
    toolResults: [done('r', REQUEST, { waiting: false })],
  },
};

const failedStep = SHAPES['all failed'] as StepSnapshot;
const settledStep = SHAPES.settled as StepSnapshot;
/** The run's steps before this one: a failure streak of 0 to 3, and a reset streak. */
const PRIORS: readonly (readonly StepSnapshot[])[] = [
  [],
  [failedStep],
  [failedStep, failedStep],
  [failedStep, failedStep, failedStep],
  [settledStep, failedStep, failedStep],
];
const FINISHES: readonly FinishReason[] = [
  'tool-calls',
  'stop',
  'length',
  'content-filter',
  'other',
  'error',
];
const APPROVAL: SuspensionInfo = {
  kind: 'approval',
  toolName: 'send_invoice',
  toolCallId: 'w',
  approvalId: 'approval-w',
};
const PORT: SuspensionInfo = { kind: 'user_input', toolName: ASK, toolCallId: 'q' };

/**
 * The history an approval resume settles its step from: the step's calls with
 * its first call gated and approved, then each settled call's result. The
 * resume-yield reading is taken from it, as both layers take it.
 */
function replayHistory(step: StepSnapshot): ModelMessage[] {
  const calls = (step.toolCalls ?? []) as readonly Call[];
  const results = stepToolResults(step);
  const gated = calls[0];
  return [
    { role: 'user', content: 'Book the Harbour Cafe for a deep clean next Tuesday.' },
    {
      role: 'assistant',
      content: [
        ...calls.map((c) => ({ type: 'tool-call' as const, ...c })),
        ...(gated
          ? [
              {
                type: 'tool-approval-request' as const,
                approvalId: 'approval-1',
                toolCallId: gated.toolCallId,
              },
            ]
          : []),
      ],
    },
    {
      role: 'tool',
      content: [
        ...(gated
          ? [{ type: 'tool-approval-response' as const, approvalId: 'approval-1', approved: true }]
          : []),
        ...calls.flatMap((c) => {
          const result = results.get(c.toolCallId);
          if (result === undefined) return [];
          const output = isToolError(result)
            ? { type: 'error-text' as const, value: 'booking calendar unavailable' }
            : { type: 'json' as const, value: (result as { output: never }).output };
          return [
            {
              type: 'tool-result' as const,
              toolCallId: c.toolCallId,
              toolName: c.toolName,
              output,
            },
          ];
        }),
      ],
    },
  ];
}

type Point<T extends Record<string, readonly unknown[]>> = { [K in keyof T]: T[K][number] };

/** Every combination of the axes' values. */
function* product<T extends Record<string, readonly unknown[]>>(axes: T): Generator<Point<T>> {
  const keys = Object.keys(axes);
  function* walk(index: number, chosen: Record<string, unknown>): Generator<Point<T>> {
    const key = keys[index];
    if (key === undefined) {
      yield chosen as Point<T>;
      return;
    }
    for (const value of axes[key] ?? []) yield* walk(index + 1, { ...chosen, [key]: value });
  }
  yield* walk(0, {});
}

// ── The runner ──────────────────────────────────────────────────────────────

interface RunnerCase {
  readonly replay: boolean;
  /** The step the runner reads: the replayed step, or the settled live step. */
  readonly step: StepSnapshot & { readonly finishReason: FinishReason };
  readonly approvalSuspension: SuspensionInfo | undefined;
  readonly observedSteps: readonly StepSnapshot[];
  readonly maxSteps: number | undefined;
  readonly messages: readonly ModelMessage[];
  /** The lifecycle normalizer marks any finish but `tool-calls` terminal. */
  readonly lifecycleTerminal: boolean;
  readonly pendingApproval: boolean;
}

type WrittenSeal = 'stop' | 'error' | null;

/**
 * main 720716cc, ai-sdk-model-step-runner.ts:866-918: the seal the runner
 * wrote. On main `step` and `settledLiveStep` are one snapshot for a live step
 * (the settled one) and the replayed step for a replay. Returns the seal before
 * and after the I/O gate.
 */
function runnerSealOnMain(r: RunnerCase): { readonly decided: WrittenSeal; written: WrittenSeal } {
  const { step, approvalSuspension, observedSteps } = r;
  const settledLiveStep = step;
  const yieldedToUser = r.replay
    ? resumeYieldsTurnToUser([...r.messages])
    : liveStepYieldsTurnToUser({
        finishReason: step.finishReason,
        step: settledLiveStep,
        ...(approvalSuspension ? { suspension: approvalSuspension } : {}),
      });
  const terminalToolFailure =
    !approvalSuspension &&
    (liveToolStepHasFailure({
      finishReason: step.finishReason,
      step: r.replay ? step : settledLiveStep,
    }) ||
      toolFailureLimitReached(observedSteps) ||
      (!yieldedToUser &&
        step.finishReason === 'tool-calls' &&
        r.maxSteps !== undefined &&
        modelStepCount(observedSteps) >= r.maxSteps));
  const decided: WrittenSeal = terminalToolFailure ? 'error' : yieldedToUser ? 'stop' : null;
  const gateOpen = !r.lifecycleTerminal && !r.pendingApproval;
  return { decided, written: gateOpen ? decided : null };
}

/** The runner after RD-2: the rule's seal for what it can see, behind the same gate. */
function runnerSealOnHead(r: RunnerCase) {
  const state = runnerStepState({
    replay: r.replay,
    step: r.step,
    finishReason: r.step.finishReason,
    approvalSuspension: r.approvalSuspension,
    observedSteps: r.observedSteps,
    maxSteps: r.maxSteps,
    messages: r.messages,
  });
  const disposition = stepDisposition(state);
  const decided: WrittenSeal =
    disposition.seal === 'stop' || disposition.seal === 'error' ? disposition.seal : null;
  const gateOpen = !r.lifecycleTerminal && !r.pendingApproval;
  return {
    decided,
    written: gateOpen ? decided : null,
    // D4: the rule yields while the failure budget reads spent.
    d4: disposition.next === 'yield' && state.toolFailureLimitReached,
  };
}

function runnerCases(): RunnerCase[] {
  const cases: RunnerCase[] = [];
  for (const { shape, finish, approval, prior, limit, replay } of product({
    shape: Object.keys(SHAPES),
    finish: FINISHES,
    approval: [false, true],
    prior: PRIORS,
    limit: ['none', 'at', 'below'] as const,
    replay: [false, true],
  })) {
    // A replay is always a `tool-calls` step and never raises an approval:
    // the runner suppresses the generation and stamps it so.
    if (replay && (finish !== 'tool-calls' || approval)) continue;
    const snapshot = SHAPES[shape] as StepSnapshot;
    const observedSteps = [...prior, snapshot];
    const count = modelStepCount(observedSteps);
    cases.push({
      replay,
      step: { ...snapshot, finishReason: finish },
      approvalSuspension: approval ? APPROVAL : undefined,
      observedSteps,
      maxSteps: limit === 'none' ? undefined : limit === 'at' ? count : count + 1,
      messages: replay ? replayHistory(snapshot) : [],
      lifecycleTerminal: finish !== 'tool-calls',
      pendingApproval: approval,
    });
  }
  return cases;
}

describe('RD-2 sweep: the runner after RD-2 against main', () => {
  const cases = runnerCases();

  it(`writes the same seal as main for all ${String(cases.length)} generated steps`, () => {
    const differ = cases.filter((r) => runnerSealOnMain(r).written !== runnerSealOnHead(r).written);
    expect(differ).toEqual([]);
  });

  it('decides differently from main only where the gate already hid it', () => {
    // A finish other than `tool-calls` with the failure budget spent: main
    // decided `error`, the rule says the provider's finish sealed it. The
    // normalizer marked the lifecycle terminal on that finish, so neither wrote.
    const differ = cases.filter((r) => runnerSealOnMain(r).decided !== runnerSealOnHead(r).decided);
    expect(differ.length).toBeGreaterThan(0);
    for (const r of differ) {
      expect(r.lifecycleTerminal).toBe(true);
      expect(toolFailureLimitReached(r.observedSteps)).toBe(true);
      expect(runnerSealOnMain(r).decided).toBe('error');
      expect(runnerSealOnHead(r).decided).toBeNull();
    }
  });

  it('never reaches D4 (a yield with the failure budget spent) from a real step', () => {
    expect(cases.filter((r) => runnerSealOnHead(r).d4)).toEqual([]);
  });
});

// ── The loop ────────────────────────────────────────────────────────────────

interface LoopCase {
  readonly stepResult: ModelStepResult;
  readonly steps: readonly StepSnapshot[];
  readonly pendingSuspension: SuspensionInfo | null;
  readonly resumeYieldSettled: boolean;
  readonly stepLimit: number;
  readonly content: 'empty_responses_exceeded' | 'repetition_detected' | null;
  readonly judged: boolean;
  readonly cancel: boolean;
}

const MODEL_ID = 'test/model';

/**
 * Guards with turn-guards.ts's order (the failure budget, then the content
 * guards a replay skips) over a given content verdict, and a judge with a
 * given verdict, each recording every call it gets.
 */
function recordingGuards(c: LoopCase) {
  const calls: string[] = [];
  const guards: TurnGuards = {
    observe: (step, signature, observed = [step.step]) => {
      calls.push(`observe ${signature} steps=${String(observed.length)}`);
      if (toolFailureLimitReached(observed)) {
        return { kind: 'tool_failures_exceeded', reasonCode: 'consecutive_tool_failures' };
      }
      if (step.approvalReplay || c.content === null) return null;
      return { kind: c.content, reasonCode: `sweep_${c.content}` };
    },
    judgeProgress: async (step, steps) => {
      calls.push(
        `judge replay=${String(step.approvalReplay === true)} steps=${String(steps.length)}`
      );
      return c.judged
        ? { kind: 'no_progress_judged', reasonCode: 'judged_no_progress_at_sweep' }
        : null;
    },
  };
  return { guards, calls };
}

function endingSummary(ending: StepEnding) {
  return {
    terminalError: ending.terminalError?.kind ?? null,
    terminalSuspension: ending.terminalSuspension?.kind ?? null,
    terminalFinishReason: ending.terminalFinishReason ?? null,
  };
}

const tripSummary = (trip: TurnGuardTrip | null) =>
  trip === null ? null : `${trip.kind}/${trip.reasonCode}`;

/** main 720716cc: classifyCompletedStep, stepEnding, then run-agent-turn.ts:833-855. */
async function loopOnMain(c: LoopCase) {
  const { guards, calls } = recordingGuards(c);
  const { yieldedToUser, guardTrip, durableStepError } = await classifyCompletedStep({
    stepResult: c.stepResult,
    steps: c.steps,
    pendingSuspension: c.pendingSuspension,
    resumeYieldSettled: c.resumeYieldSettled,
    modelId: MODEL_ID,
    turnGuards: guards,
  });
  const ending = stepEnding({
    durableStepError,
    pendingSuspension: c.pendingSuspension,
    yieldedToUser,
    finishReason: c.stepResult.finishReason,
  });
  const next = durableStepError
    ? `fail:${durableStepError.kind}`
    : c.cancel
      ? 'cancelled'
      : c.pendingSuspension
        ? `suspend:${c.pendingSuspension.kind}`
        : c.stepResult.finishReason === 'tool-calls' && !yieldedToUser
          ? 'continue'
          : 'finalize';
  return { ending: endingSummary(ending), next, trip: tripSummary(guardTrip), calls };
}

/** The loop after RD-2: decideCompletedStep, stepEndingOf, then the branch after the commit. */
async function loopOnHead(c: LoopCase) {
  const { guards, calls } = recordingGuards(c);
  const { next: decided, guardTrip } = await decideCompletedStep({
    stepResult: c.stepResult,
    steps: c.steps,
    pendingSuspension: c.pendingSuspension,
    resumeYieldSettled: c.resumeYieldSettled,
    stepLimit: c.stepLimit,
    modelId: MODEL_ID,
    turnGuards: guards,
  });
  const ending = stepEndingOf(decided, c.pendingSuspension, c.stepResult.finishReason);
  const next =
    decided.next === 'fail'
      ? `fail:${decided.error}`
      : c.cancel
        ? 'cancelled'
        : decided.next === 'continue' || decided.next === 'pause-at-step-limit'
          ? 'continue'
          : decided.next === 'suspend' && c.pendingSuspension
            ? `suspend:${c.pendingSuspension.kind}`
            : 'finalize';
  return { ending: endingSummary(ending), next, trip: tripSummary(guardTrip), calls, decided };
}

function loopCases(): LoopCase[] {
  const cases: LoopCase[] = [];
  for (const axes of product({
    shape: Object.keys(SHAPES),
    finish: FINISHES,
    stepApproval: [false, true],
    port: [false, true],
    prior: PRIORS,
    limit: ['at', 'below'] as const,
    liveResumeYield: [false, true],
    content: [null, 'empty_responses_exceeded', 'repetition_detected'] as const,
    judged: [false, true],
    cancel: [false, true],
    replay: [false, true],
  })) {
    const { shape, finish, stepApproval, port, prior, limit, replay } = axes;
    // The real runner stamps every replay `tool-calls` and never raises an
    // approval on one; a live step's resume reading is free (the loop's own
    // stop-yield branch), a replay's comes from its history.
    if (replay && (finish !== 'tool-calls' || stepApproval || axes.liveResumeYield)) continue;
    const snapshot = SHAPES[shape] as StepSnapshot;
    const steps = [...prior, snapshot];
    const count = modelStepCount(steps);
    const stepResult: ModelStepResult = {
      uiMessages: [],
      responseMessages: [],
      step: snapshot,
      finishReason: finish,
      ...(stepApproval ? { suspension: APPROVAL } : {}),
      ...(replay ? { approvalReplay: true } : {}),
    };
    cases.push({
      stepResult,
      steps,
      pendingSuspension: port ? PORT : stepApproval ? APPROVAL : null,
      resumeYieldSettled: replay
        ? resumeYieldsTurnToUser(replayHistory(snapshot))
        : axes.liveResumeYield,
      stepLimit: limit === 'at' ? count : count + 1,
      content: axes.content,
      judged: axes.judged,
      cancel: axes.cancel,
    });
  }
  return cases;
}

describe('RD-2 sweep: the loop after RD-2 against main', () => {
  const cases = loopCases();

  it(`commits, moves and calls the guards as main for all ${String(cases.length)} generated steps`, async () => {
    const differ: unknown[] = [];
    for (const c of cases) {
      const main = await loopOnMain(c);
      const { decided, ...head } = await loopOnHead(c);
      if (JSON.stringify(main) !== JSON.stringify(head)) differ.push({ c, main, head });
    }
    expect(differ).toEqual([]);
  });

  it("parks at the step limit exactly where main's next pass would", async () => {
    for (const c of cases) {
      const { decided } = await loopOnHead(c);
      if (decided.next !== 'continue' && decided.next !== 'pause-at-step-limit') continue;
      const parks: StepDisposition['next'] =
        modelStepCount(c.steps) >= c.stepLimit ? 'pause-at-step-limit' : 'continue';
      expect(decided.next).toBe(parks);
    }
  });
});
