/**
 * The turn loop's adapter onto the W0b content guards (plan §7 W0b item 11).
 *
 * `guards/` holds policy and nothing else — Hermes' own separation, and what
 * keeps each guard a ~100-line module with a documented incident behind it. This
 * is the shim that turns one completed step into the observations they take, and
 * one tripped guard into the turn's classified terminal error.
 */

import { EmptyResponseGuard } from '../guards/empty-response.js';
import { RepetitionGuard } from '../guards/repetition.js';
import type { ModelStepResult, RunAgentTurnErrorKind } from './types.js';

/**
 * Empty steps that trip the guard AT THIS SEAM. One — not Hermes' two — because
 * a step is not a dispatch attempt: the loop only continues on `tool-calls`, and
 * a step that called a tool is never empty, so an empty step is always the LAST
 * one of the turn and a streak of two is unreachable here. What the guard buys
 * is that such a turn now ends as a classified failure with a reason instead of
 * completing "successfully" with a blank reply. `EmptyResponseGuard` keeps the
 * configurable streak for the attempt seam, where consecutive empties are the
 * shape the donor's incident actually had.
 */
const STEP_EMPTY_RESPONSE_THRESHOLD = 1;

export interface TurnGuardTrip {
  /** The terminal error kind the turn fails under. */
  readonly kind: RunAgentTurnErrorKind;
  /** The guard's own reason code, from its closed vocabulary, for the log. */
  readonly reasonCode: string;
}

export interface TurnGuards {
  observe(step: ModelStepResult, signature: string): TurnGuardTrip | null;
}

/**
 * One set of guards for one turn. Per instance and in-memory, like
 * `DoomLoopTracker`: a resumed run starts fresh streaks, which is the safe
 * direction — a guard can only ever fire later than it might have, never sooner.
 */
export function createTurnGuards(): TurnGuards {
  const emptyResponseGuard = new EmptyResponseGuard(STEP_EMPTY_RESPONSE_THRESHOLD);
  const repetitionGuard = new RepetitionGuard();
  return {
    /**
     * Reads the step snapshot rather than the response messages: `step.text` is
     * the model-visible answer, `step.toolCalls` is whether the step ACTED, and
     * `step.reasoningText` is output the transcript does not show — the three
     * facts the guards need, already sanitized by the step runner.
     *
     * The empty-response verdict wins when both fire: a blank step is why the
     * turn is being stopped, and "it repeated itself" would be the wrong cause.
     */
    observe(step, signature) {
      const snapshot = step.step;
      const text = typeof snapshot.text === 'string' ? snapshot.text : '';
      const reasoning = typeof snapshot.reasoningText === 'string' ? snapshot.reasoningText : '';
      const emptyReason = emptyResponseGuard.observe({
        text,
        hasToolCalls: Array.isArray(snapshot.toolCalls) && snapshot.toolCalls.length > 0,
        generatedHiddenOutput: reasoning.trim().length > 0,
        ...(typeof step.usage?.outputTokens === 'number'
          ? { outputTokens: step.usage.outputTokens }
          : {}),
        signature,
      });
      const repetitionReason = repetitionGuard.observe(text);
      if (emptyReason) return { kind: 'empty_responses_exceeded', reasonCode: emptyReason };
      if (repetitionReason) return { kind: 'repetition_detected', reasonCode: repetitionReason };
      return null;
    },
  };
}
