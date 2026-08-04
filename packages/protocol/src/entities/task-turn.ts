import { z } from 'zod';
import { effortIdSchema } from '../runtime/effort-capability.js';
import { boundedTextSchema, runtimeIdSchema } from '../runtime/limits.js';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { isoTimestampSchema } from './common.js';

/**
 * One durable conversation turn of a task: the prompt the user sent, the run it
 * started, the model selection it was sent with, and the terminal status that
 * run reached.
 *
 * This is the DURABLE mirror of the renderer's per-task turn cache. The cache
 * lives in sessionStorage, which a crash or a relaunch clears — after which the
 * task view could only rebuild the transcript from the single `runId` in the
 * URL, so every earlier turn of a multi-turn conversation vanished (live E2E
 * 2026-07-31). These rows are the read-back that survives the process.
 *
 * `ordinal` is assigned at append time and is the ONLY ordering key: turns
 * render chronologically regardless of which run the URL carries, and two
 * appends inside the same millisecond stay ordered.
 */

/** Per-turn bounds. Prompts mirror the renderer cache; snapshots stay small. */
export const TASK_TURN_LIMITS = {
  promptBytes: 8 * 1_024,
  assistantBytes: 32 * 1_024,
  /** Turns read back for one task — the newest window, oldest dropped. */
  turnsPerTask: 24,
  /**
   * Total assistant-snapshot bytes one read-back may carry. Snapshots are a
   * cache (the run ledger remains authoritative), so the newest ones are kept
   * and older ones are dropped rather than letting a long conversation exceed
   * the response cap.
   */
  assistantBudgetBytes: 256 * 1_024,
} as const;

/**
 * The run status a turn settled at, in the task view's own vocabulary. Kept as
 * an explicit enum rather than reusing the runtime `RunStatus`: this is the
 * projected state the transcript renders, including view-only states like
 * `reconnecting` that no durable run ever holds.
 */
export const taskTurnStatusSchema = z.enum([
  'queued',
  'streaming',
  'running',
  'waiting_for_approval',
  'reconciling',
  'outcome_unknown',
  'stopping',
  'done',
  'stopped',
  'failed',
  'reconnecting',
  'error',
]);
export type TaskTurnStatus = z.infer<typeof taskTurnStatusSchema>;

/**
 * The model the turn was sent with — the same closed vocabularies a run start
 * carries, so a durable turn round-trips into the composer's selection without
 * a cast and a selection that could never have run can never be persisted.
 */
export const taskTurnSelectionSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    model: runtimeModelIdSchema,
    effort: effortIdSchema,
    speed: z.enum(['standard', 'fast']),
  })
  .strict();
export type TaskTurnSelection = z.infer<typeof taskTurnSelectionSchema>;

/**
 * The assistant stream snapshot, carried as serialized JSON rather than a
 * modelled object: it is an opaque view-layer cache entry (an AI SDK
 * `UIMessage`) that the renderer already round-trips through JSON, and the
 * boundary's job here is to bound it, not to re-specify it. Absent when no
 * snapshot was cached or when the read-back dropped it to stay within budget.
 */
export const taskTurnAssistantSchema = boundedTextSchema(TASK_TURN_LIMITS.assistantBytes);

export const taskTurnSchema = z
  .object({
    runId: runtimeIdSchema,
    prompt: boundedTextSchema(TASK_TURN_LIMITS.promptBytes),
    projectId: runtimeIdSchema.nullable(),
    selection: taskTurnSelectionSchema,
    status: taskTurnStatusSchema,
    assistantJson: taskTurnAssistantSchema.optional(),
    createdAt: isoTimestampSchema,
  })
  .strict();
export type TaskTurn = z.infer<typeof taskTurnSchema>;

/** The append request: one turn addressed to the task that owns it. */
export const appendTaskTurnRequestSchema = z
  .object({ taskId: runtimeIdSchema, turn: taskTurnSchema })
  .strict();
export type AppendTaskTurnRequest = z.infer<typeof appendTaskTurnRequestSchema>;
