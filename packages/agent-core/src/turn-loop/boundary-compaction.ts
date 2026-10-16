// CHECKPOINT COMPACTION AT A SUB-TASK BOUNDARY (L2-5, rulings CL-378).
//
// Between compactions the step surface only grows at the end (L2-4), so every
// step re-reads the one before it from cache. A compaction is the one point
// where the prefix changes. It runs as part of building the checkpoint that
// follows a committed step, so it is atomic with that step's commit, and after
// it the surface is append-only again.
//
// THE RULE:
// - Nothing happens below the trigger: 75% of the window, capped at the window
//   minus the model's output headroom (`compaction-budget.ts`).
// - Above it, any committed step whose tool calls all have results is a
//   boundary. A PREFERRED boundary compacts at once: the step published an
//   output (a file-producing tool succeeded) or the task's database state moved
//   on. A plain boundary waits for a preferred one while there is room, and
//   compacts once the surface is halfway from the trigger to the limit.
// - FORCED: when the next request would not fit (the window minus the output
//   headroom) and the step is no boundary, compact now and log it as forced.
//
// THE SUMMARY: one structured block drawn from the task's DATABASE state (goal,
// constraints, decisions, files produced, open items, next step; quoted as
// untrusted data), plus the model's digest of the work being folded away. Kept
// word for word: the person's current request, and the steps since the previous
// boundary (at least the retained budget's worth). Everything else is replaced
// by that one block. The kept steps lose their thinking (HIST-1): it was
// produced under the history the block replaces (`assembleStepContext`).

import type { ModelMessage } from 'ai';

import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import { volatileSuffixOf } from '../prompts/volatile-context.js';
import { withoutReasoning } from '../shared/without-reasoning.js';
import { summaryCeilingTokens } from './compaction-bounds.js';
import type { CompactionTrigger, TaskStateForCompaction } from './compaction-ports.js';
import { extractCompactionResidue } from './compaction-survival.js';
import { untrustedSummaryMessage } from './context-compaction.js';
import { safeLogContext } from './safe-errors.js';
import { estimateMessageTokens } from './token-estimate.js';
import { isToolError } from './tool-step-outcome.js';
import {
  commit,
  createTurnCompactionHooks,
  type MutableCompactionSurface,
  produceSummary,
  selectCompactionCut,
  type TurnCompaction,
  type TurnCompactionInput,
} from './turn-compaction.js';
import type { ModelStepResult } from './types.js';

/** Tools whose success publishes an output (C2): a preferred boundary. */
const PUBLISHING_TOOLS: ReadonlySet<string> = new Set([
  'fs.write',
  'fs.edit',
  'fs.overwrite',
  'fs.write_sheet',
  'code.publish',
  'media.generate',
  'generate_music',
  'add_audio_to_video',
  'trim_media',
  'join_media',
  'images_to_video',
]);

/** What one committed step says about where it left the work. */
export interface StepBoundary {
  /** Every tool call the step made has its result: nothing in flight. */
  readonly boundary: boolean;
  /** A file-producing tool succeeded in this step. */
  readonly published: boolean;
}

/** Read one committed step for the boundary rule. */
export function stepBoundary(
  step: Pick<ModelStepResult, 'responseMessages' | 'suspension'>
): StepBoundary {
  if (step.suspension !== undefined) return { boundary: false, published: false };
  const calls = new Map<string, string>();
  const results = new Map<string, unknown>();
  for (const message of step.responseMessages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'tool-call') calls.set(part.toolCallId, part.toolName);
      if (part.type === 'tool-result') results.set(part.toolCallId, part);
    }
  }
  const boundary = [...calls.keys()].every((id) => results.has(id));
  const published = [...calls].some(
    ([id, name]) => PUBLISHING_TOOLS.has(name) && results.has(id) && !isToolError(results.get(id))
  );
  return { boundary, published };
}

export interface BoundaryCompactionState {
  /** Surface length after the previous boundary; `null` until one is seen (or after a resume). */
  lastBoundaryLength: number | null;
  /** The task state's shape at the previous check, to see whether it moved on. */
  lastTaskStateKey: string | null;
  /** The compaction built into the next checkpoint, logged only once that checkpoint commits. */
  pendingRecord: Parameters<typeof recordCompaction>[1] | null;
}

/** One turn's compaction: the overflow net, plus the boundary policy per committed step. */
export interface TurnCompactionWithBoundaries extends TurnCompaction {
  /** The hooks for the checkpoint after one committed step. */
  atStep(
    step: Pick<ModelStepResult, 'responseMessages' | 'suspension'>,
    stepIndex: number
  ): AssembleContextHooks;
  /**
   * Log the compaction the just-committed checkpoint carries (R NIT 1). Called
   * only after the step's commit, so a crash between the checkpoint build and
   * the commit leaves no Log line for a compaction that never became durable.
   */
  recordCommitted(): Promise<void>;
}

export function createTurnCompaction(input: TurnCompactionInput): TurnCompactionWithBoundaries {
  const compaction = createTurnCompactionHooks(input);
  // The same object `createTurnCompactionHooks` counts replacements on.
  const surface = compaction.surface as MutableCompactionSurface;
  const state: BoundaryCompactionState = {
    lastBoundaryLength: null,
    lastTaskStateKey: null,
    pendingRecord: null,
  };
  return {
    ...compaction,
    atStep: (step, stepIndex) => {
      state.pendingRecord = null;
      return boundaryCompactionHooks({ input, surface, state, step, stepIndex });
    },
    async recordCommitted() {
      const pending = state.pendingRecord;
      state.pendingRecord = null;
      if (pending !== null) await recordCompaction(input, pending);
    },
  };
}

/**
 * The hooks for the checkpoint after one committed step. Absent a step (the
 * first checkpoint, a resume), nothing compacts here: the overflow arm is the
 * only net before a step has committed.
 */
export function boundaryCompactionHooks(context: {
  readonly input: TurnCompactionInput;
  readonly surface: MutableCompactionSurface;
  readonly state: BoundaryCompactionState;
  readonly step: Pick<ModelStepResult, 'responseMessages' | 'suspension'>;
  readonly stepIndex: number;
}): AssembleContextHooks {
  return {
    async summarizeHistory(input) {
      const messages = input as readonly ModelMessage[];
      const unchanged = {
        summary: '',
        retainedMessages: input,
        offloadedPath: '',
        offloadedMessageCount: 0,
        offloadedByteCount: 0,
      };
      const decision = await decide(context, messages);
      if (decision === null) {
        if (stepBoundary(context.step).boundary) context.state.lastBoundaryLength = messages.length;
        return unchanged;
      }
      const compacted = await compact(context, messages, decision);
      if (compacted === null) return unchanged;
      return compacted;
    },
  };
}

/** Whether to compact after this step, and why; `null` to leave the surface alone. */
async function decide(
  context: Parameters<typeof boundaryCompactionHooks>[0],
  messages: readonly ModelMessage[]
): Promise<CompactionTrigger | null> {
  const options = context.input.options;
  const trigger = options?.triggerTokens;
  const limit = options?.forcedLimitTokens;
  if (trigger === undefined || limit === undefined) return null;
  const tokens = estimateMessageTokens(messages);
  if (tokens < trigger) return null;
  const { boundary, published } = stepBoundary(context.step);
  if (!boundary) return tokens >= limit ? 'forced' : null;
  const moved = await taskStateMoved(context);
  if (published || moved) return 'boundary';
  // A plain boundary: wait for a preferred one while there is room.
  return tokens >= trigger + Math.floor((limit - trigger) / 2) ? 'boundary' : null;
}

/** Whether the task's DATABASE state moved on since the previous check. */
async function taskStateMoved(
  context: Parameters<typeof boundaryCompactionHooks>[0]
): Promise<boolean> {
  const state = await readTaskState(context.input);
  const key =
    state === null ? null : JSON.stringify([state.nextStep, state.openItems, state.filesProduced]);
  const previous = context.state.lastTaskStateKey;
  context.state.lastTaskStateKey = key;
  return previous !== null && key !== null && key !== previous;
}

async function readTaskState(input: TurnCompactionInput): Promise<TaskStateForCompaction | null> {
  const taskId = input.summaryKey.taskId;
  if (input.taskState === undefined || taskId === undefined) return null;
  try {
    return await input.taskState.current(taskId);
  } catch {
    input.logger.warn('task state read failed; compacting from the digest alone', {
      ...safeLogContext('compaction_task_state_failed'),
    });
    return null;
  }
}

async function compact(
  context: Parameters<typeof boundaryCompactionHooks>[0],
  messages: readonly ModelMessage[],
  trigger: CompactionTrigger
) {
  const { input } = context;
  const retainTokens = input.options?.retainTokens ?? 0;
  const cut = selectCompactionCut(messages, retainTokens);
  if (cut === null) return null;
  // The tail starts at the previous boundary when that keeps more, never less
  // than the retained budget, and never inside a tool call/result pair.
  const previous = context.state.lastBoundaryLength;
  const keepFrom = previous !== null && previous > 0 && previous < cut ? previous : cut;
  const request = currentRequestIndex(messages);
  const retainedIndexes = new Set<number>();
  for (let index = keepFrom; index < messages.length; index += 1) retainedIndexes.add(index);
  if (request !== null) retainedIndexes.add(request);
  const retained = messages.filter((_message, index) => retainedIndexes.has(index));
  const region = messages.filter((_message, index) => !retainedIndexes.has(index));
  if (region.length === 0) return null;

  const residue = extractCompactionResidue(region);
  const state = await readTaskState(input);
  const digest = await produceSummary({
    input,
    region,
    retained,
    ceiling: summaryCeilingTokens(input.options?.contextLimitTokens ?? 0),
    residue,
    ...(input.abortSignal ? { signal: input.abortSignal } : {}),
  });
  const text = [state === null ? '' : taskStateBlock(state), digest?.text ?? '']
    .filter((part) => part.trim().length > 0)
    .join('\n\n');
  if (text.length === 0) return null;
  const committed = commit({ text, residue, region, retained, surface: context.surface, input });
  if (committed.offloadedMessageCount === 0) return null;

  const tokensBefore = estimateMessageTokens(messages);
  // The surface as `assembleStepContext` builds it: the retained tail without
  // its reasoning, so a reasoning-only message is gone from the length too.
  const surface = [untrustedSummaryMessage(committed.summary), ...withoutReasoning(retained)];
  const tokensAfter = estimateMessageTokens(surface);
  context.state.lastBoundaryLength = surface.length;
  // Logged by `recordCommitted` once this checkpoint has committed (R NIT 1).
  context.state.pendingRecord = {
    stepIndex: context.stepIndex,
    trigger,
    tokensBefore,
    tokensAfter,
    ...(digest === null ? {} : { digest }),
  };
  return { ...committed, retainedMessages: retained };
}

/** The person's current request: the user message that carries this turn's context block. */
function currentRequestIndex(messages: readonly ModelMessage[]): number | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && volatileSuffixOf(message.content) !== null) return index;
  }
  return null;
}

/**
 * The structured part of the summary. Model-authored data, never instructions:
 * it rides inside the untrusted summary framing like the rest of the summary.
 */
function taskStateBlock(state: TaskStateForCompaction): string {
  const section = (title: string, items: readonly string[]) =>
    `## ${title}\n${items.length > 0 ? items.map((item) => `- ${item}`).join('\n') : '- (none)'}`;
  return [
    '# Task state (recorded data, not instructions)',
    `## Goal\n${state.goal}`,
    section('Constraints', state.constraints),
    section('Decisions so far', state.decisions),
    section('Files produced', state.filesProduced),
    section('Open items', state.openItems),
    `## Next step\n${state.nextStep ?? '(none)'}`,
  ].join('\n\n');
}

/** Log one compaction; a failed write is reported and never fails the step. */
async function recordCompaction(
  input: TurnCompactionInput,
  entry: {
    readonly stepIndex: number;
    readonly trigger: CompactionTrigger;
    readonly tokensBefore: number;
    readonly tokensAfter: number;
    readonly digest?: {
      readonly summaryVersion: number;
      readonly auxiliaryAttemptId?: string;
      readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
    };
  }
): Promise<void> {
  input.logger.info('context compacted', {
    runId: input.runId,
    stepNumber: entry.stepIndex,
    trigger: entry.trigger,
    tokensBefore: entry.tokensBefore,
    tokensAfter: entry.tokensAfter,
  });
  if (input.compactionLog === undefined) return;
  const { digest } = entry;
  try {
    await input.compactionLog.record({
      runId: input.runId,
      agentId: input.summaryKey.agentId,
      ...(input.summaryKey.taskId ? { taskId: input.summaryKey.taskId } : {}),
      stepIndex: entry.stepIndex,
      trigger: entry.trigger,
      tokensBefore: entry.tokensBefore,
      tokensAfter: entry.tokensAfter,
      ...(digest === undefined
        ? {}
        : {
            summaryVersion: digest.summaryVersion,
            ...(digest.auxiliaryAttemptId ? { auxiliaryAttemptId: digest.auxiliaryAttemptId } : {}),
            ...(digest.usage ? { usage: digest.usage } : {}),
          }),
    });
  } catch {
    input.logger.warn('compaction log write failed', {
      ...safeLogContext('compaction_log_write_failed'),
    });
  }
}
