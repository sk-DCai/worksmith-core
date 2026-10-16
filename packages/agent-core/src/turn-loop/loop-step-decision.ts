// The turn loop's adapter onto the shared rule (RD-2): the rule's input built
// from the loop's state, with the stateful guards and the judge consulted only
// where the rule reads them, and the rule's answer turned back into what the
// loop commits.

import type { FinishReason } from 'ai';

import {
  ATTEMPT_SPEND_REFUSAL_TURN_ERROR,
  type AttemptSpendRefusal,
} from './attempt-spend-checkpoint.js';
import type { stallTurnErrorKind } from './failed-dispatch.js';
import {
  AmbiguousToolEffectError,
  InterruptedToolDeliveryError,
  ToolLifecycleFailureError,
  ToolOperationConflictError,
} from './in-memory-tool-lifecycle.js';
import {
  asksJudge,
  type CompletedStepState,
  type DispatchFailure,
  reachesGuards,
  type StepDisposition,
  stepDisposition,
} from './next-after-step.js';
import { safeTurnError } from './safe-errors.js';
import { stepToolCalls } from './step-facts.js';
import { modelStepCount } from './tool-step-outcome.js';
import type { TurnGuards, TurnGuardTrip } from './turn-guards.js';
import { type StepEnding, stepEnding } from './turn-outcomes.js';
import { stepYieldsTurnToUser } from './turn-yield.js';
import type { ModelStepResult, StepSnapshot, SuspensionInfo } from './types.js';

/** What the loop knows about a completed step before its outcome is committed. */
export interface LoopStep {
  readonly stepResult: ModelStepResult;
  /** The run's steps including this one, settled from the history after it. */
  readonly steps: readonly StepSnapshot[];
  /** The suspension port's, else the one the step raised. */
  readonly pendingSuspension: SuspensionInfo | null;
  /** On an approval resume, `resumeYieldsTurnToUser` over the history after the replay. */
  readonly resumeYieldSettled: boolean;
  readonly stepLimit: number;
  readonly modelId: string;
  readonly turnGuards: TurnGuards;
}

/**
 * The rule's state before any guard is read. A replay is always a `tool-calls`
 * step: the runner suppresses the generation and stamps it so.
 */
function unguardedState(loop: LoopStep): CompletedStepState {
  const { stepResult } = loop;
  const facts = {
    suspension: loop.pendingSuspension?.kind ?? null,
    toolCalls: stepToolCalls(stepResult.step),
    toolFailureLimitReached: false,
    atStepLimit: modelStepCount(loop.steps) >= loop.stepLimit,
    judgedNoProgress: false,
    // The loop reads cancellation after the commit, which never changes it.
    cancelRequested: false,
    resumeYieldSettled: loop.resumeYieldSettled,
  };
  if (stepResult.approvalReplay) return { kind: 'approval-replay', ...facts };
  return {
    kind: 'live-step',
    ...facts,
    finishReason: stepResult.finishReason,
    callsYieldingTool: stepYieldsTurnToUser(stepResult.step),
    contentGuard: null,
  };
}

/** A guard's verdict as the rule's facts: the failure budget, or a content guard. */
function withGuardTrip(state: CompletedStepState, trip: TurnGuardTrip): CompletedStepState {
  if (trip.kind === 'tool_failures_exceeded') return { ...state, toolFailureLimitReached: true };
  if (
    state.kind === 'live-step' &&
    (trip.kind === 'empty_responses_exceeded' || trip.kind === 'repetition_detected')
  ) {
    return { ...state, contentGuard: trip.kind };
  }
  throw new Error(`Unhandled turn guard verdict: ${trip.kind}`);
}

/**
 * What a completed step commits, by the shared rule. The guards keep history,
 * so `observe` runs only when the step reaches them and the judge only when
 * the rule asks it (`reachesGuards`, `asksJudge`), with the arguments and in
 * the order the loop has always used. The trip, if any, is returned for the log.
 */
export async function decideCompletedStep(
  loop: LoopStep
): Promise<{ readonly next: StepDisposition; readonly guardTrip: TurnGuardTrip | null }> {
  if (loop.stepResult.waitingForCredit)
    return { next: { next: 'continue', seal: 'open' }, guardTrip: null };
  const { stepResult, steps, turnGuards } = loop;
  let state = unguardedState(loop);
  if (!reachesGuards(state)) return { next: stepDisposition(state), guardTrip: null };
  const observed = turnGuards.observe(
    stepResult,
    `${loop.modelId}|${stepResult.finishReason}`,
    steps
  );
  if (observed !== null) state = withGuardTrip(state, observed);
  const judged = asksJudge(state)
    ? ((await turnGuards.judgeProgress?.(stepResult, steps)) ?? null)
    : null;
  if (judged !== null) state = { ...state, judgedNoProgress: true };
  return { next: stepDisposition(state), guardTrip: observed ?? judged };
}

/** The terminal fields the committed checkpoint carries for the rule's disposition. */
export function stepEndingOf(
  next: StepDisposition,
  pendingSuspension: SuspensionInfo | null,
  finishReason: FinishReason
): StepEnding {
  return stepEnding({
    durableStepError: next.next === 'fail' ? safeTurnError(next.error) : undefined,
    pendingSuspension: next.next === 'suspend' ? pendingSuspension : null,
    yieldedToUser: next.next === 'yield',
    finishReason,
  });
}

/**
 * Why a dispatch threw, in the order the loop's catch has always told the
 * causes apart. The usage-fragment limit is the loop's own guard: its catch
 * fails the turn before anything here is read.
 */
export function dispatchFailureOf(
  cause: unknown,
  stall: ReturnType<typeof stallTurnErrorKind> | undefined,
  spendRefusal: AttemptSpendRefusal | undefined
): DispatchFailure {
  if (cause instanceof InterruptedToolDeliveryError) return { cause: 'interrupted-delivery' };
  if (cause instanceof AmbiguousToolEffectError) return { cause: 'ambiguous-effect' };
  if (cause instanceof ToolLifecycleFailureError || cause instanceof ToolOperationConflictError) {
    return { cause: 'tool-lifecycle' };
  }
  if (stall !== undefined) return { cause: 'stall', turnError: stall };
  if (spendRefusal !== undefined) {
    return { cause: 'spend-refused', turnError: ATTEMPT_SPEND_REFUSAL_TURN_ERROR[spendRefusal] };
  }
  return { cause: 'other' };
}

/** The suspension the rule's `suspend` leaves for a failed dispatch: the ambiguous effect's. */
export function ambiguousEffectSuspension(cause: unknown): SuspensionInfo {
  if (!(cause instanceof AmbiguousToolEffectError)) {
    throw new Error('Only an ambiguous tool effect suspends a failed dispatch');
  }
  return {
    kind: 'ambiguous_effect',
    toolName: cause.operation.toolName,
    toolCallId: cause.operation.toolCallId,
  };
}
