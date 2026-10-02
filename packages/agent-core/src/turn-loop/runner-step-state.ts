// The step runner's adapter onto the shared rule (RD-2): the rule's input built
// from what the runner can see when its SDK step has settled.

import type { FinishReason, ModelMessage } from 'ai';

import type { CompletedStepState } from './next-after-step.js';
import { stepToolCalls } from './step-facts.js';
import { modelStepCount, toolFailureLimitReached } from './tool-step-outcome.js';
import { resumeYieldsTurnToUser, stepYieldsTurnToUser } from './turn-yield.js';
import type { StepSnapshot, SuspensionInfo } from './types.js';

/** What the runner knows once its SDK step has settled. */
export interface RunnerStep {
  /** An approval resume: the approved calls replayed and the generation was suppressed. */
  readonly replay: boolean;
  /** The step whose calls decide: the replayed step, or the settled live step. */
  readonly step: StepSnapshot;
  readonly finishReason: FinishReason;
  /** The approval this step raised (a live step only). */
  readonly approvalSuspension: SuspensionInfo | undefined;
  /** The run's steps including this one, settled from the history after it. */
  readonly observedSteps: readonly StepSnapshot[];
  readonly maxSteps: number | undefined;
  /** The history after the replay (`input.messages` and the response messages). */
  readonly messages: readonly ModelMessage[];
}

/**
 * The rule's state for what the runner can see. The content guards, the
 * progress judge, cancellation and the suspension port belong to the loop,
 * so they read as not tripped here; when the loop's fuller answer ends a tool
 * step with an error the runner left open, `open-message-seal.ts` closes it.
 */
export function runnerStepState(runner: RunnerStep): CompletedStepState {
  const facts = {
    toolCalls: stepToolCalls(runner.step),
    toolFailureLimitReached: toolFailureLimitReached(runner.observedSteps),
    atStepLimit:
      runner.maxSteps !== undefined && modelStepCount(runner.observedSteps) >= runner.maxSteps,
    judgedNoProgress: false,
    cancelRequested: false,
  };
  if (runner.replay) {
    return {
      kind: 'approval-replay',
      ...facts,
      suspension: null,
      resumeYieldSettled: resumeYieldsTurnToUser(runner.messages),
    };
  }
  return {
    kind: 'live-step',
    ...facts,
    finishReason: runner.finishReason,
    suspension: runner.approvalSuspension?.kind ?? null,
    callsYieldingTool: stepYieldsTurnToUser(runner.step),
    contentGuard: null,
    // A live step never runs on an approval resume: the runner replays those.
    resumeYieldSettled: false,
  };
}
