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
import { createProgressCheck, type ProgressJudge } from './progress-judge.js';
import { toolFailureLimitReached } from './tool-step-outcome.js';
import type { ModelStepResult, RunAgentTurnErrorKind, StepSnapshot } from './types.js';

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

/**
 * How much of one tool call's input goes into the work fingerprint.
 *
 * The fingerprint only has to tell two calls APART, and it never leaves this
 * process — it is not logged, not persisted and not published. A prefix plus the
 * full length distinguishes a 4KB write from a 4KB write of something else
 * without holding a second copy of every tool argument for the length of a turn.
 */
const WORK_INPUT_PREFIX = 512;

/**
 * What a step DID, as a string two steps can be compared on.
 *
 * `null` means "cannot tell", and the repetition guard reads that as progress:
 * a guard that cannot see what a step did must not conclude it did nothing new.
 * The tool NAME alone is not enough — three reads of three different files share
 * it — so the input rides along, which is why this is built defensively: model
 * arguments are parsed JSON in practice, and a value that will not serialize
 * tells us nothing either way.
 */
function stepWorkSignature(toolCalls: readonly unknown[] | undefined): string | null {
  if (!Array.isArray(toolCalls)) return null;
  if (toolCalls.length === 0) return '';
  const parts: string[] = [];
  for (const call of toolCalls) {
    if (typeof call !== 'object' || call === null) return null;
    // `toolCallId` is deliberately NOT read: it is unique per call, so including
    // it would make every step look like new work and switch the guard off.
    const { toolName, input } = call as { toolName?: unknown; input?: unknown };
    if (typeof toolName !== 'string') return null;
    let serialized: string;
    try {
      serialized = JSON.stringify(input) ?? 'undefined';
    } catch {
      return null;
    }
    parts.push(
      `${toolName}#${String(serialized.length)}#${serialized.slice(0, WORK_INPUT_PREFIX)}`
    );
  }
  // A newline separates the calls because neither half of a part can contain
  // one: a tool name is an identifier, and `JSON.stringify` escapes a newline
  // inside a string rather than emitting it.
  return parts.join('\n');
}

export interface TurnGuardTrip {
  /** The terminal error kind the turn fails under. */
  readonly kind: RunAgentTurnErrorKind;
  /** The guard's own reason code, from its closed vocabulary, for the log. */
  readonly reasonCode: string;
}

export interface TurnGuards {
  observe(
    step: ModelStepResult,
    signature: string,
    steps?: readonly StepSnapshot[]
  ): TurnGuardTrip | null;
  /**
   * JEV-DECIDE-1: the outside progress judgement, for a completed step that
   * would continue the turn and tripped no guard. Absent without a judge.
   */
  judgeProgress?(
    step: ModelStepResult,
    steps: readonly StepSnapshot[]
  ): Promise<TurnGuardTrip | null>;
}

/** What the progress judgement needs from the turn; no judge means none is made. */
export interface TurnProgressOptions {
  readonly judge?: ProgressJudge | undefined;
  readonly stepLimit: number;
  readonly now: () => number;
}

/**
 * Text/progress guards are per invocation. The tool-failure budget instead
 * reads durable step snapshots, so approval and process restarts preserve it.
 */
export function createTurnGuards(progress?: TurnProgressOptions): TurnGuards {
  const emptyResponseGuard = new EmptyResponseGuard(STEP_EMPTY_RESPONSE_THRESHOLD);
  const repetitionGuard = new RepetitionGuard();
  const progressCheck = progress ? createProgressCheck(progress) : undefined;
  return {
    ...(progressCheck
      ? {
          async judgeProgress(step: ModelStepResult, steps: readonly StepSnapshot[]) {
            const trigger = await progressCheck.check(step, steps);
            return trigger === null
              ? null
              : {
                  kind: 'no_progress_judged' as const,
                  reasonCode: `judged_no_progress_at_${trigger}`,
                };
          },
        }
      : {}),
    /**
     * Reads the step snapshot rather than the response messages: `step.text` is
     * the model-visible answer, `step.toolCalls` is whether the step ACTED, and
     * `step.reasoningText` is output the transcript does not show — the three
     * facts the guards need, already sanitized by the step runner.
     *
     * The empty-response verdict wins when both fire: a blank step is why the
     * turn is being stopped, and "it repeated itself" would be the wrong cause.
     */
    observe(step, signature, steps = [step.step]) {
      if (toolFailureLimitReached(steps)) {
        return { kind: 'tool_failures_exceeded', reasonCode: 'consecutive_tool_failures' };
      }
      // Replay only settles a previously generated tool step, so it must not
      // count twice toward the in-memory text/progress guards.
      if (step.approvalReplay) return null;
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
      // The tool calls are what makes the repetition guard's cross-step check
      // able to tell a loop from progress. They are read here rather than in the
      // guard because `guards/` holds policy and this shim holds the step shape.
      const repetitionReason = repetitionGuard.observe({
        text,
        progress: stepWorkSignature(snapshot.toolCalls),
      });
      if (emptyReason) return { kind: 'empty_responses_exceeded', reasonCode: emptyReason };
      if (repetitionReason) return { kind: 'repetition_detected', reasonCode: repetitionReason };
      return null;
    },
  };
}
