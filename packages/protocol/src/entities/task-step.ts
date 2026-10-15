import { z } from 'zod';
import { RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/limits.js';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

/**
 * A task's step log as the three task views read it (L1-5): the chat card, the
 * Tasks row's progress line and the task detail timeline. `tasks.listSteps`
 * (L1-3) returns pages of these, oldest first, from durable records only, so a
 * background task agent's progress is readable without its transcript mounted.
 *
 * The CONSUMER defines this shape (L1-5 contract-first); L1-3 implements the
 * query to it. Every entry is a projection of one durable row with a stable,
 * source-qualified id (`<kind>:<source row id>`), so paging and re-reads never
 * produce a duplicate-looking step.
 *
 * Every entry carries `at` (when it happened) and `attempt`: the C1 execution
 * episode it belongs to, numbered from 1 per job. A job resumed after a crash
 * shows its later steps under attempt 2, which is how the views say "resumed ·
 * attempt 2" without a separate counter.
 *
 * Tokens and cost are per model step and may be missing until L2-2 records
 * them: they default to `'not-reported'`, which the views show as such, never
 * as zero.
 */

export const TASK_STEP_LIMITS = {
  /** One page of `tasks.listSteps`. */
  pageItems: 200,
  defaultLimit: 100,
  idCharacters: 256,
  cursorCharacters: 512,
  toolNameCharacters: 128,
  /** A one-line summary: a step's own summary, a tool call's sanitized description. */
  summaryCharacters: 512,
  artifactNameCharacters: 255,
  mimeTypeCharacters: 128,
  /** Outputs one checkpoint links (the artifacts produced so far). */
  checkpointOutputs: 64,
  /** The brief's own limit (start_task, L1-2). */
  goalCharacters: 8_000,
  stateItems: 32,
  stateItemCharacters: 512,
} as const;

const stepIdSchema = idSchema.max(TASK_STEP_LIMITS.idCharacters);
const summarySchema = z.string().min(1).max(TASK_STEP_LIMITS.summaryCharacters);

/** The C1 execution episode a step belongs to, from 1 per job. */
export const taskStepAttemptNumberSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** A model step's token split, as L2-2 records it. */
export const taskStepTokensSchema = z
  .object({
    uncached: nonnegativeSafeIntegerSchema,
    cacheRead: nonnegativeSafeIntegerSchema,
    cacheWrite: nonnegativeSafeIntegerSchema,
    output: nonnegativeSafeIntegerSchema,
    reasoning: nonnegativeSafeIntegerSchema,
  })
  .strict();
export type TaskStepTokens = z.infer<typeof taskStepTokensSchema>;

/** "Not reported" is a value, distinct from zero (L2-2). */
export const notReportedSchema = z.literal('not-reported');

/** A reference to an output the job produced (a C2 registry entry). */
export const taskStepOutputSchema = z
  .object({
    artifactId: stepIdSchema,
    name: z.string().min(1).max(TASK_STEP_LIMITS.artifactNameCharacters),
    mimeType: z.string().min(1).max(TASK_STEP_LIMITS.mimeTypeCharacters).nullable(),
  })
  .strict();
export type TaskStepOutput = z.infer<typeof taskStepOutputSchema>;

/**
 * How a tool call ended, in C1's terms: `ok` succeeded, `failed` is proven
 * failure, `denied` never ran (the gate refused it), `uncertain` may or may not
 * have happened and is never retried blindly (the views show it as needs-you).
 */
export const taskStepToolOutcomeSchema = z.enum(['ok', 'failed', 'denied', 'uncertain']);
export type TaskStepToolOutcome = z.infer<typeof taskStepToolOutcomeSchema>;

/**
 * Why an execution episode began: the first run of the job, a resume after the
 * app restarted, or recovery of an interrupted step (C1: reclaim or replacement).
 */
export const taskStepAttemptReasonSchema = z.enum(['started', 'resumed-after-restart', 'recovery']);
export type TaskStepAttemptReason = z.infer<typeof taskStepAttemptReasonSchema>;

const stateItemsSchema = z
  .array(z.string().min(1).max(TASK_STEP_LIMITS.stateItemCharacters))
  .max(TASK_STEP_LIMITS.stateItems);

/** The task-state file's content at one version (L1-3), bounded for the wire. */
export const taskStateSnapshotSchema = z
  .object({
    goal: z.string().min(1).max(TASK_STEP_LIMITS.goalCharacters),
    decisions: stateItemsSchema,
    openItems: stateItemsSchema,
    nextStep: z.string().min(1).max(TASK_STEP_LIMITS.stateItemCharacters).nullable(),
  })
  .strict();
export type TaskStateSnapshot = z.infer<typeof taskStateSnapshotSchema>;

const common = {
  /** `<kind>:<source row id>`, stable across re-reads and pages. */
  id: stepIdSchema,
  at: isoTimestampSchema,
  attempt: taskStepAttemptNumberSchema,
};

export const taskModelStepSchema = z
  .object({
    ...common,
    kind: z.literal('model-step'),
    /** The step's order within the job, from 1. */
    stepNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    /** The model's own one-line summary of the step, when it gave one. */
    summary: summarySchema.nullable(),
    tokens: z.union([taskStepTokensSchema, notReportedSchema]).default('not-reported'),
    costMicrocents: z
      .union([nonnegativeSafeIntegerSchema, notReportedSchema])
      .default('not-reported'),
  })
  .strict();

export const taskToolCallStepSchema = z
  .object({
    ...common,
    kind: z.literal('tool-call'),
    toolName: z.string().min(1).max(TASK_STEP_LIMITS.toolNameCharacters),
    outcome: taskStepToolOutcomeSchema,
    /** What the call did, sanitized (the receipt's description). */
    summary: summarySchema.nullable(),
    /** The model step that issued the call, when known. */
    modelStepId: stepIdSchema.nullable(),
    /** The durable receipt (run_tool_receipts), when one was recorded. */
    receiptId: stepIdSchema.nullable(),
    /** The output this call produced, when it registered one. */
    output: taskStepOutputSchema.nullable(),
  })
  .strict();

export const taskCheckpointStepSchema = z
  .object({
    ...common,
    kind: z.literal('checkpoint'),
    checkpointKey: stepIdSchema,
    /** The task-state version this checkpoint links, when one was written. */
    taskStateVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
    /** The outputs produced so far, as linked by the checkpoint. */
    outputs: z.array(taskStepOutputSchema).max(TASK_STEP_LIMITS.checkpointOutputs),
  })
  .strict();

export const taskAttemptStepSchema = z
  .object({
    ...common,
    kind: z.literal('attempt'),
    reason: taskStepAttemptReasonSchema,
    /** The checkpoint this episode started from; null for the first. */
    fromCheckpointKey: stepIdSchema.nullable(),
    /**
     * The run this episode executes, whose usage (RunUsage.runId) belongs to it;
     * null while no run has been admitted for the episode yet.
     */
    runId: stepIdSchema.nullable(),
    /**
     * The PRODUCT run (`runs.id`) behind `runId`, the identity the agent's
     * activity names its runs and receipts by, so a run's ending recorded there
     * can be placed in this episode. Null while no run was admitted; absent
     * from records written before it was projected.
     */
    productRunId: stepIdSchema.nullable().optional(),
  })
  .strict();

export const taskStateStepSchema = z
  .object({
    ...common,
    kind: z.literal('task-state'),
    /** Increases with every committed step that rewrote the task-state file. */
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    /** The content at this version; null when the page carries only the reference. */
    state: taskStateSnapshotSchema.nullable(),
  })
  .strict();

/**
 * CL-298 (L1-5b): the rest of the ONE record the three views read. Each entry
 * carries fixed-vocabulary fields only: never the relayed text, the person's
 * words or Jev's full distribution.
 */

/** An instruction the main chat relayed (L1-4 `task_message`), once the task took it in. */
export const taskRelayStepSchema = z
  .object({
    ...common,
    kind: z.literal('relay'),
    /** What arrived from the main chat; the text itself never leaves the inbox. */
    relay: z.enum(['instruction']),
  })
  .strict();

/** The rules L1-1 decides by; a rule added later reads as `other` until named here. */
export const TASK_ROUTING_RULES = [
  'open-ask-user-reply',
  'task-card-reply',
  'slash-command',
  'stop-running-task',
  'empty-or-attachment-only',
  'sensitive-content',
  'jev-off',
  'needs-clarifying',
  'about-running-task',
  'task-threshold',
  'chat-or-low-confidence',
  'evaluation-fallback',
] as const;
export const taskRoutingRuleSchema = z.enum([...TASK_ROUTING_RULES, 'other']);
export type TaskRoutingRule = z.infer<typeof taskRoutingRuleSchema>;

/**
 * Why the job exists: Jev's decision on the main chat's message that started it
 * (L1-1's decision log), at the head of the log. Absent when the main agent
 * started the job without a routed message.
 */
export const taskRoutingStepSchema = z
  .object({
    ...common,
    kind: z.literal('routing'),
    route: z.enum(['chat', 'task']),
    action: z.enum(['chat', 'start-task', 'running-task', 'stop-task', 'clarify']),
    rule: taskRoutingRuleSchema,
    /** Jev's probability for the route it chose; null when a rule decided. */
    confidence: z.number().min(0).max(1).nullable(),
  })
  .strict();

/** An output C2 registered for one of the job's runs, shown as soon as it is registered. */
export const taskOutputStepSchema = z
  .object({
    ...common,
    kind: z.literal('output'),
    /** The product run that produced it. */
    runId: stepIdSchema,
    output: taskStepOutputSchema,
  })
  .strict();

export const taskStepSchema = z.discriminatedUnion('kind', [
  taskModelStepSchema,
  taskToolCallStepSchema,
  taskCheckpointStepSchema,
  taskAttemptStepSchema,
  taskStateStepSchema,
  taskRelayStepSchema,
  taskRoutingStepSchema,
  taskOutputStepSchema,
]);
export type TaskStep = z.infer<typeof taskStepSchema>;
export type TaskStepKind = TaskStep['kind'];
export type TaskModelStep = z.infer<typeof taskModelStepSchema>;
export type TaskToolCallStep = z.infer<typeof taskToolCallStepSchema>;
export type TaskCheckpointStep = z.infer<typeof taskCheckpointStepSchema>;
export type TaskAttemptStep = z.infer<typeof taskAttemptStepSchema>;
export type TaskStateStep = z.infer<typeof taskStateStepSchema>;
export type TaskRelayStep = z.infer<typeof taskRelayStepSchema>;
export type TaskRoutingStep = z.infer<typeof taskRoutingStepSchema>;
export type TaskOutputStep = z.infer<typeof taskOutputStepSchema>;

/** An opaque paging cursor; only the query that issued it can read it. */
export const taskStepCursorSchema = z.string().min(1).max(TASK_STEP_LIMITS.cursorCharacters);

/** The input L1-3's `tasks.listSteps` takes. */
export const taskStepListRequestSchema = z
  .object({
    taskId: idSchema,
    cursor: taskStepCursorSchema.optional(),
    limit: z
      .number()
      .int()
      .positive()
      .max(TASK_STEP_LIMITS.pageItems)
      .default(TASK_STEP_LIMITS.defaultLimit),
  })
  .strict();
export type TaskStepListRequest = z.infer<typeof taskStepListRequestSchema>;

const isOldestFirst = (items: readonly TaskStep[]) =>
  items.every((item, index) => {
    const previous = items[index - 1];
    return previous === undefined || Date.parse(previous.at) <= Date.parse(item.at);
  });

/**
 * One page, oldest first; `nextCursor` is null on the last page. The page is
 * also held to the public response cap: a query returns fewer items (and a
 * cursor) rather than a response the boundary would reject.
 */
export const taskStepPageSchema = withSerializedByteCap(
  z
    .object({
      items: z.array(taskStepSchema).max(TASK_STEP_LIMITS.pageItems),
      nextCursor: taskStepCursorSchema.nullable(),
    })
    .strict(),
  RUNTIME_LIMITS.responseBytes,
  'Task step page'
).refine((page) => isOldestFirst(page.items), {
  message: 'items must be oldest first',
  path: ['items'],
});
export type TaskStepPage = z.infer<typeof taskStepPageSchema>;
