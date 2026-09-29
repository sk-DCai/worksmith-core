/**
 * JEV-DECIDE-1: an outside judge for one question, "is this run still making
 * progress?", asked only at the two points where the loop must choose between
 * carrying on and stopping: when a call comes back identical for the 3rd time
 * or later (the same moment RG-1's note appears), and on the step that reaches
 * the step limit.
 *
 * Agent-core knows nothing about which model answers or where its key lives:
 * the host passes a {@link ProgressJudge} in through `RunAgentTurnOptions`
 * (desktop implements it with Jev; tests with a stub). Only a `'stuck'` verdict
 * changes anything, and all it changes is whether the turn carries on: the
 * turn ends as `no_progress_judged`. Every other answer, a throw, or no judge
 * at all leaves today's rules exactly as they are. It never touches a tool call,
 * a result or RG-1's note.
 *
 * The summary is built from the steps' own calls and results, but it carries
 * only tool names, true/false comparisons and counts. Inputs and results are
 * compared here, in memory, and never leave this module.
 */

import { REPEATED_CALL_NOTE_FROM } from '../guards/repetition.js';
import { canonicalStringify } from './canonical-hash.js';
import { isToolError, modelStepCount, stepToolResults } from './tool-step-outcome.js';
import type { ModelStepResult, StepSnapshot } from './types.js';

/** The two decision points the judge is asked at. */
export type ProgressTrigger = 'repeated_call' | 'step_limit';

/** One completed tool call, as the judge sees it: a name and three facts. */
export interface ProgressCall {
  readonly tool: string;
  /** The same tool was called with this exact input earlier in the run. */
  readonly sameInput: boolean;
  /** ...and it came back with the same result as that call's last time. */
  readonly sameResult: boolean;
  readonly failed: boolean;
}

/** What the judge is shown. Secret-free by construction, and under 1 KB. */
export interface ProgressSummary {
  readonly trigger: ProgressTrigger;
  readonly step: number;
  readonly stepLimit: number;
  readonly elapsedSeconds: number;
  /** The last {@link PROGRESS_RECENT_CALLS} calls, oldest first. */
  readonly recentCalls: readonly ProgressCall[];
  /** Distinct tool-and-input pairs among `recentCalls`. */
  readonly distinctInputs: number;
  /** Distinct results among `recentCalls`. */
  readonly distinctResults: number;
  /** The most times any one call has come back identical in a row, over the run. */
  readonly longestIdenticalRun: number;
}

/** Only a confident answer is `'stuck'` or `'progressing'`; the host owns the threshold. */
export type ProgressVerdict = 'stuck' | 'progressing' | 'unsure';

export interface ProgressJudge {
  judge(summary: ProgressSummary): Promise<ProgressVerdict>;
}

/** How many recent calls the summary carries. */
export const PROGRESS_RECENT_CALLS = 8;
/** Repeat-point asks are at least this many model steps apart. */
export const PROGRESS_REASK_AFTER_STEPS = 5;
/** At most this many repeat-point asks per turn invocation (plus one at the step limit). */
export const PROGRESS_MAX_REPEAT_ASKS = 3;
/** Tool names are short identifiers; any other name is shown as {@link OTHER_TOOL}. */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,40}$/u;
const OTHER_TOOL = 'other_tool';

export interface ProgressCheck {
  /**
   * Called for a completed step that would continue the turn. Resolves to the
   * trigger the judge was confidently `'stuck'` at, or null to carry on.
   */
  check(step: ModelStepResult, steps: readonly StepSnapshot[]): Promise<ProgressTrigger | null>;
}

interface SeenCall extends ProgressCall {
  readonly inputKey: string;
  readonly resultKey: string;
}

function safeToolName(name: string): string {
  return TOOL_NAME.test(name) ? name : OTHER_TOOL;
}

/** Canonical JSON, or a key equal to nothing else when the value has none. */
function comparable(value: unknown, unique: () => string): string {
  try {
    return canonicalStringify(value);
  } catch {
    return unique();
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The turn's progress check, or undefined when the host passed no judge. State
 * is per invocation and in memory, like the other turn guards; a restarted turn
 * reads the durable steps it resumes with on its first check.
 */
export function createProgressCheck(input: {
  readonly judge?: ProgressJudge | undefined;
  readonly stepLimit: number;
  readonly now: () => number;
}): ProgressCheck | undefined {
  const { judge, stepLimit, now } = input;
  if (judge === undefined) return undefined;
  const startedAt = now();
  const last = new Map<string, { readonly resultKey: string; readonly count: number }>();
  const seenInputs = new Set<string>();
  let recent: readonly SeenCall[] = [];
  let processed = 0;
  let longestIdenticalRun = 0;
  let uniqueKeys = 0;
  let lastStepRepeated = false;
  let repeatAsks = 0;
  let lastAskStep: number | undefined;
  let askedAtLimit = false;
  const unique = () => {
    uniqueKeys += 1;
    return `\u0000unique:${String(uniqueKeys)}`;
  };

  /** Record every step not yet seen, in order; only the newest decides `lastStepRepeated`. */
  const ingest = (steps: readonly StepSnapshot[]) => {
    for (; processed < steps.length; processed += 1) {
      const snapshot = steps[processed];
      if (snapshot === undefined) continue;
      const results = stepToolResults(snapshot);
      let repeated = false;
      for (const call of snapshot.toolCalls ?? []) {
        const fields = record(call);
        const id = fields?.toolCallId;
        const toolName = fields?.toolName;
        if (typeof id !== 'string' || typeof toolName !== 'string' || !results.has(id)) continue;
        const result = record(results.get(id));
        const inputKey = `${toolName}\n${comparable(fields?.input, unique)}`;
        const resultKey = comparable([result?.output ?? null, result?.error ?? null], unique);
        const previous = last.get(inputKey);
        const sameResult = previous?.resultKey === resultKey;
        const count = sameResult ? previous.count + 1 : 1;
        last.set(inputKey, { resultKey, count });
        longestIdenticalRun = Math.max(longestIdenticalRun, count);
        if (count >= REPEATED_CALL_NOTE_FROM) repeated = true;
        recent = [
          ...recent,
          {
            tool: safeToolName(toolName),
            sameInput: seenInputs.has(inputKey),
            sameResult,
            failed: isToolError(result),
            inputKey,
            resultKey,
          },
        ].slice(-PROGRESS_RECENT_CALLS);
        seenInputs.add(inputKey);
      }
      lastStepRepeated = repeated;
    }
  };

  const triggerFor = (step: number): ProgressTrigger | null => {
    if (step >= stepLimit && !askedAtLimit) {
      askedAtLimit = true;
      return 'step_limit';
    }
    const due = lastAskStep === undefined || step - lastAskStep >= PROGRESS_REASK_AFTER_STEPS;
    if (lastStepRepeated && repeatAsks < PROGRESS_MAX_REPEAT_ASKS && due) {
      repeatAsks += 1;
      return 'repeated_call';
    }
    return null;
  };

  return {
    async check(stepResult, steps) {
      // A replay settles a step already generated; it is not new work.
      if (stepResult.approvalReplay) return null;
      ingest(steps);
      const step = modelStepCount(steps);
      const trigger = triggerFor(step);
      if (trigger === null) return null;
      lastAskStep = step;
      const summary: ProgressSummary = {
        trigger,
        step,
        stepLimit,
        elapsedSeconds: Math.max(0, Math.round((now() - startedAt) / 1000)),
        recentCalls: recent.map(({ tool, sameInput, sameResult, failed }) => ({
          tool,
          sameInput,
          sameResult,
          failed,
        })),
        distinctInputs: new Set(recent.map((call) => call.inputKey)).size,
        distinctResults: new Set(recent.map((call) => call.resultKey)).size,
        longestIdenticalRun,
      };
      let verdict: ProgressVerdict;
      try {
        verdict = await judge.judge(summary);
      } catch {
        verdict = 'unsure';
      }
      return verdict === 'stuck' ? trigger : null;
    },
  };
}
