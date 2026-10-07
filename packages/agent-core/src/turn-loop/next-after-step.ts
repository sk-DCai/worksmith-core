// What follows a model step: ONE pure rule for the two seams that decide it.
//
// Two places read the same step and decide what happens next. The step runner
// (`ai-sdk-model-step-runner.ts`) decides whether to SEAL the run's message with
// its own `finish` chunk, because `finish(tool-calls)` is normalized away and a
// turn that ends on a tool step would otherwise leave the message open. The turn
// loop (`run-agent-turn.ts`) decides the durable checkpoint and whether to
// continue, suspend, yield, complete or fail. Each used to read the step through
// its own copy of the logic, so the two could drift. This module states the
// decision once, over the facts both derive, and both seams ask it (RD-2): the
// runner through `runner-step-state.ts`, the loop through `loop-step-decision.ts`.
// The runner sees fewer facts (no guards, judge, cancellation or suspension
// port), so its answer is the rule's answer for what it can see; when the loop's
// fuller answer ends a tool step with an error, `open-message-seal.ts` closes
// the message the runner left open (RUN-END-1).
//
// PURE: no I/O, no clock, no guard state. Facts that come from I/O or from
// stateful guards (the progress judge, the empty-response and repetition
// guards, cancellation, the suspension port) are INPUTS. The stateful guards
// must only be consulted when the rule would read them, so the rule also says
// when that is ({@link reachesGuards}, {@link asksJudge}). The site map, with
// file:line for every branch this mirrors, is
// run-2026-09-24/evidence/RD-1/decision-map.md (re-mapped for RD-2 in
// evidence/RD-2/plan.md); the table tests mark the rows that differed and how
// each was ruled.

import type { FinishReason } from 'ai';

import type {
  ATTEMPT_SPEND_REFUSAL_TURN_ERROR,
  AttemptSpendRefusal,
} from './attempt-spend-checkpoint.js';
import type { stallTurnErrorKind } from './failed-dispatch.js';
import type { RunAgentTurnErrorKind } from './turn-error-types.js';
import type { SuspensionInfo } from './types.js';

type SuspensionKind = SuspensionInfo['kind'];

/**
 * The step's own tool calls, as `toolStepOutcome` and `hasErroredToolCalls`
 * read them together (`tool-step-outcome.ts`, `turn-checkpoint.ts`). Settled
 * means every call has a result; `some-failed` is settled with at least one
 * error, `all-failed` is settled with nothing but errors.
 */
export type StepToolCalls = 'none' | 'unresolved' | 'all-failed' | 'some-failed' | 'all-succeeded';

/** What the stateful content guards say about this step (`turn-guards.ts` observe). */
export type ContentGuardTrip = 'empty_responses_exceeded' | 'repetition_detected';

/** Facts every completed step carries, live or replayed. */
interface CompletedStepFacts {
  /**
   * A suspension the step raised (the runner's approval request or F-62's
   * deferred sibling) or the loop's suspension port reports.
   */
  readonly suspension: SuspensionKind | null;
  readonly toolCalls: StepToolCalls;
  /** `toolFailureLimitReached` over the run's steps including this one. */
  readonly toolFailureLimitReached: boolean;
  /** `modelStepCount(steps) >= stepLimit`, including this step. */
  readonly atStepLimit: boolean;
  /** The progress judge would stop the turn here (JEV-DECIDE-1). */
  readonly judgedNoProgress: boolean;
  /** Cancellation was requested by the time the step was committed. */
  readonly cancelRequested: boolean;
}

/** A step the provider generated in this dispatch. */
export interface LiveStepState extends CompletedStepFacts {
  readonly kind: 'live-step';
  readonly finishReason: FinishReason;
  /** `stepYieldsTurnToUser(step)`: the step called `ask_user`, or a `request_from_agent` that waits. */
  readonly callsYieldingTool: boolean;
  readonly contentGuard: ContentGuardTrip | null;
  /**
   * The loop's post-replay resume-yield reading: `resumeYieldsTurnToUser` over
   * the sealed messages on an approval resume, false otherwise. Only the loop's
   * `stop` branch reads it for a live step; the production runner never returns
   * a live step on an approval resume, so it is false there.
   */
  readonly resumeYieldSettled: boolean;
}

/**
 * An approval resume: the runner replayed the approved calls and suppressed
 * the provider generation, so the step is the suspended one, now settled, and
 * its finish reason is always `tool-calls`.
 */
export interface ApprovalReplayState extends CompletedStepFacts {
  readonly kind: 'approval-replay';
  /** `resumeYieldsTurnToUser` over the history after the replay. */
  readonly resumeYieldSettled: boolean;
}

/** The kind a refused spend reservation fails under, as the spend checkpoint names it. */
type SpendRefusalTurnError = (typeof ATTEMPT_SPEND_REFUSAL_TURN_ERROR)[AttemptSpendRefusal];

/** Why a dispatch threw, as the loop's catch tells the causes apart. */
export type DispatchFailure =
  | { readonly cause: 'usage-fragment-limit' }
  | { readonly cause: 'interrupted-delivery' }
  | { readonly cause: 'ambiguous-effect' }
  | { readonly cause: 'tool-lifecycle' }
  | { readonly cause: 'stall'; readonly turnError: ReturnType<typeof stallTurnErrorKind> }
  | { readonly cause: 'spend-refused'; readonly turnError: SpendRefusalTurnError }
  | { readonly cause: 'other' };

export interface FailedDispatchState {
  readonly kind: 'dispatch-failed';
  readonly failure: DispatchFailure;
  readonly cancelRequested: boolean;
}

export type CompletedStepState = LiveStepState | ApprovalReplayState;
export type StepState = CompletedStepState | FailedDispatchState;

/**
 * How the run's message is closed before the loop commits.
 * - `open`: nothing closes it; another step or the approval card follows.
 * - `provider`: the provider's own `finish` already closed it (any finish but `tool-calls`).
 * - `stop` / `error`: the runner writes `finish(stop)` or `finish(error)`.
 */
export type MessageSeal = 'open' | 'provider' | 'stop' | 'error';

type StepFailureKind = Extract<
  RunAgentTurnErrorKind,
  | 'tool_calls_unresolved'
  | 'tool_failures_exceeded'
  | 'empty_responses_exceeded'
  | 'repetition_detected'
  | 'no_progress_judged'
  | 'output_limit_exceeded'
  | 'content_filtered'
  | 'model_stream_failed'
>;

/** What a completed step commits and how its message is sealed. */
export type StepDisposition =
  | { readonly next: 'continue'; readonly seal: 'open' }
  /** RT-3: the step commits open and the run segment ends `step_limit_exceeded`, parked resumable. */
  | { readonly next: 'pause-at-step-limit'; readonly seal: 'error' }
  | {
      readonly next: 'suspend';
      readonly suspension: SuspensionKind;
      readonly seal: 'open' | 'provider';
    }
  | { readonly next: 'yield'; readonly seal: 'stop' | 'provider' }
  | { readonly next: 'complete'; readonly seal: 'provider' }
  | { readonly next: 'fail'; readonly error: StepFailureKind; readonly seal: 'error' | 'provider' };

/**
 * Cancellation changes what the loop RETURNS, never what the step commits or
 * how it was sealed, and a failing step keeps its failure.
 */
export type AfterCompletedStep =
  | StepDisposition
  | { readonly next: 'cancelled'; readonly after: Exclude<StepDisposition, { next: 'fail' }> };

export type AfterFailedDispatch =
  | { readonly next: 'cancelled' }
  /** The turn ends `model_outcome_unknown`. */
  | { readonly next: 'uncertain' }
  | { readonly next: 'suspend'; readonly suspension: 'ambiguous_effect' }
  | {
      readonly next: 'fail';
      readonly error:
        | Exclude<
            | 'model_usage_fragment_limit'
            | 'tool_lifecycle_failed'
            | ReturnType<typeof stallTurnErrorKind>,
            'model_outcome_unknown'
          >
        | SpendRefusalTurnError;
    }
  /** Hand to the recovery policy: transport retry, overflow compaction, failover or backoff. */
  | { readonly next: 'recover' };

export type NextAfterStep = AfterCompletedStep | AfterFailedDispatch;

function assertNever(value: never): never {
  throw new Error(`Unhandled step state: ${JSON.stringify(value)}`);
}

function settled(toolCalls: StepToolCalls): boolean {
  return toolCalls === 'all-failed' || toolCalls === 'some-failed' || toolCalls === 'all-succeeded';
}

/** The step's yield to the person, if it made one. */
function yieldedToPerson(state: CompletedStepState): boolean {
  switch (state.kind) {
    case 'approval-replay':
      return state.resumeYieldSettled;
    case 'live-step':
      if (state.finishReason === 'tool-calls') {
        return state.toolCalls === 'all-succeeded' && state.callsYieldingTool;
      }
      return state.finishReason === 'stop' && state.resumeYieldSettled;
    default:
      return assertNever(state);
  }
}

function finishReasonOf(state: CompletedStepState): FinishReason {
  return state.kind === 'live-step' ? state.finishReason : 'tool-calls';
}

/** What ends a step before any guard is read: a suspension, an unresolved tool step, a yield. */
function endingBeforeGuards(state: CompletedStepState): StepDisposition | null {
  const toolCallsFinish = finishReasonOf(state) === 'tool-calls';
  // A suspension is not a failure, so it wins over the finish reason and the tools.
  if (state.suspension !== null) {
    return {
      next: 'suspend',
      suspension: state.suspension,
      seal: toolCallsFinish ? 'open' : 'provider',
    };
  }
  if (toolCallsFinish && !settled(state.toolCalls)) {
    return { next: 'fail', error: 'tool_calls_unresolved', seal: 'error' };
  }
  if (yieldedToPerson(state)) return { next: 'yield', seal: toolCallsFinish ? 'stop' : 'provider' };
  return null;
}

/** The failure budget, then the content guards, in the loop's order; the judge comes after. */
function guardBeforeJudge(state: CompletedStepState): StepFailureKind | null {
  if (state.toolFailureLimitReached) return 'tool_failures_exceeded';
  // An approval replay only settles a step already generated, so the content
  // guards never see it twice.
  return state.kind === 'live-step' ? state.contentGuard : null;
}

/**
 * Whether the step reaches the guards: no suspension, unresolved tool step or
 * yield ended it first. The content guards and the judge keep history, so a
 * caller consults them only when this is true.
 */
export function reachesGuards(state: CompletedStepState): boolean {
  return endingBeforeGuards(state) === null;
}

/**
 * Whether the progress judge is asked: only a step that reaches the guards and
 * would continue the turn (`tool-calls`), and only when neither the failure
 * budget nor a content guard already stopped it. The judge can end the turn; it
 * can never keep a stopped one going.
 */
export function asksJudge(state: CompletedStepState): boolean {
  return (
    finishReasonOf(state) === 'tool-calls' &&
    reachesGuards(state) &&
    guardBeforeJudge(state) === null
  );
}

function finishDisposition(finishReason: FinishReason, atStepLimit: boolean): StepDisposition {
  switch (finishReason) {
    case 'tool-calls':
      return atStepLimit
        ? { next: 'pause-at-step-limit', seal: 'error' }
        : { next: 'continue', seal: 'open' };
    case 'stop':
      return { next: 'complete', seal: 'provider' };
    case 'length':
      return { next: 'fail', error: 'output_limit_exceeded', seal: 'provider' };
    case 'content-filter':
      return { next: 'fail', error: 'content_filtered', seal: 'provider' };
    case 'error':
    case 'other':
      return { next: 'fail', error: 'model_stream_failed', seal: 'provider' };
    default:
      return assertNever(finishReason);
  }
}

/**
 * What a completed step commits and how its message is sealed: everything but
 * cancellation, which the loop reads after the commit and which never changes
 * the commit ({@link AfterCompletedStep}).
 */
export function stepDisposition(state: CompletedStepState): StepDisposition {
  const ending = endingBeforeGuards(state);
  if (ending !== null) return ending;
  const finishReason = finishReasonOf(state);
  const toolCallsFinish = finishReason === 'tool-calls';
  const trip =
    guardBeforeJudge(state) ??
    (toolCallsFinish && state.judgedNoProgress ? 'no_progress_judged' : null);
  if (trip !== null)
    return { next: 'fail', error: trip, seal: toolCallsFinish ? 'error' : 'provider' };
  return finishDisposition(finishReason, state.atStepLimit);
}

function afterCompletedStep(state: CompletedStepState): AfterCompletedStep {
  const disposition = stepDisposition(state);
  if (disposition.next === 'fail' || !state.cancelRequested) return disposition;
  return { next: 'cancelled', after: disposition };
}

/**
 * What a failed dispatch's cause leads to, once cancellation is ruled out. A
 * fragment-limit failure is the loop's own guard and fails before cancellation
 * is even read.
 */
export function failedDispatchDisposition(
  failure: DispatchFailure
): Exclude<AfterFailedDispatch, { readonly next: 'cancelled' }> {
  switch (failure.cause) {
    case 'usage-fragment-limit':
      return { next: 'fail', error: 'model_usage_fragment_limit' };
    case 'interrupted-delivery':
      return { next: 'uncertain' };
    case 'ambiguous-effect':
      return { next: 'suspend', suspension: 'ambiguous_effect' };
    case 'tool-lifecycle':
      return { next: 'fail', error: 'tool_lifecycle_failed' };
    case 'stall':
      return failure.turnError === 'model_outcome_unknown'
        ? { next: 'uncertain' }
        : { next: 'fail', error: failure.turnError };
    case 'spend-refused':
      return { next: 'fail', error: failure.turnError };
    case 'other':
      return { next: 'recover' };
    default:
      return assertNever(failure);
  }
}

function afterFailedDispatch(state: FailedDispatchState): AfterFailedDispatch {
  const { failure } = state;
  if (failure.cause === 'usage-fragment-limit' || !state.cancelRequested) {
    return failedDispatchDisposition(failure);
  }
  return { next: 'cancelled' };
}

/** What follows a model step: the one decision the runner and the turn loop must share. */
export function nextAfterStep(state: CompletedStepState): AfterCompletedStep;
export function nextAfterStep(state: FailedDispatchState): AfterFailedDispatch;
export function nextAfterStep(state: StepState): NextAfterStep;
export function nextAfterStep(state: StepState): NextAfterStep {
  switch (state.kind) {
    case 'live-step':
    case 'approval-replay':
      return afterCompletedStep(state);
    case 'dispatch-failed':
      return afterFailedDispatch(state);
    default:
      return assertNever(state);
  }
}
