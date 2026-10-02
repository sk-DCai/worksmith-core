// The step facts both adapters of the shared rule read the same way (RD-2):
// `runner-step-state.ts` for the step runner, `loop-step-decision.ts` for the
// turn loop.

import type { StepToolCalls } from './next-after-step.js';
import { toolStepOutcome } from './tool-step-outcome.js';
import { hasErroredToolCalls } from './turn-checkpoint.js';
import type { StepSnapshot } from './types.js';

/**
 * A step's own tool calls as the rule reads them: `toolStepOutcome` matches
 * calls to results by id, and `hasErroredToolCalls` tells a settled step with
 * an error from a clean one (the reading `liveStepYieldsTurnToUser` and
 * `liveToolStepHasFailure` take together).
 */
export function stepToolCalls(step: StepSnapshot): StepToolCalls {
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
