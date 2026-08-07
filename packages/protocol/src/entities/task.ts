import { z } from 'zod';
import { DEFAULT_AGENT_ID } from './agent.js';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

export const taskStatusSchema = z.enum([
  'draft',
  'queued',
  'running',
  'awaiting_approval',
  'paused',
  'completed',
  'failed',
  'canceled',
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

/**
 * Where a task runs. `local` tasks execute on this machine; `cloud` tasks were
 * dispatched to a remote worker and carry the grey cloud status glyph in the
 * sidebar (design-reference §07 E1). Cloud tasks can also error before any
 * tool runs (e.g. a bad git ref).
 */
export const taskKindSchema = z.enum(['local', 'cloud']);
export type TaskKind = z.infer<typeof taskKindSchema>;

/**
 * The workflow the task was started with. `sites` tasks show a blue Sites badge
 * on the user message (design-reference §07 B); `default` covers ordinary runs.
 */
export const taskWorkflowSchema = z.enum(['default', 'sites']);
export type TaskWorkflow = z.infer<typeof taskWorkflowSchema>;

export const taskLifecycleSchema = z.enum(['open', 'delivered', 'accepted', 'abandoned']);
export type TaskLifecycle = z.infer<typeof taskLifecycleSchema>;

export const howStartedSchema = z.enum(['user', 'schedule', 'event']);
export type HowStarted = z.infer<typeof howStartedSchema>;

const taskFields = {
  id: idSchema,
  projectId: idSchema.nullable(),
  sessionId: idSchema.nullable().optional(),
  title: z.string().min(1),
  outcome: z.string().min(1).nullable(),
  triggerProvenance: z.string().min(1).nullable(),
  status: taskStatusSchema,
  kind: taskKindSchema.default('local'),
  workflow: taskWorkflowSchema.default('default'),
  /** Reference to the Workflow DevKit run that backs this task, if started. */
  worldRunRef: z.string().nullable(),
  /** True when the user pinned the task (design-reference §01 Pinned). */
  pinned: z.boolean().default(false),
  /** Muted/dimmed preview variant in the sidebar. */
  dimmed: z.boolean().default(false),
  /** Human-readable duration for a manually-stopped task, e.g. "26m 33s". */
  stoppedAfter: z.string().nullable().default(null),
  /**
   * How long the fleet actually EXECUTED on this task, summed over its runs'
   * `runs.worked_ms`. Null means nothing has been recorded — never zero.
   *
   * MILLISECONDS, formatted at the edge, unlike the preformatted
   * {@link stoppedAfter} beside it. That column is TEXT and predates this
   * field; this one is a projection of an integer column and has to stay
   * summable, so the entity carries the measurement and the renderer owns the
   * words (`formatWorkingElapsed`).
   *
   * The entity carried no worked-time field at all, so the transcript had
   * nothing honest to render and computed `completedAt - startedAt` instead:
   * a run that executed for 7.5s and then waited 152s at an approval gate
   * reported "Worked for 2m 39s" while `runs.worked_ms = 7546` sat in the same
   * store (F-08).
   */
  workedMs: nonnegativeSafeIntegerSchema.nullable().default(null),
  /** Redacted error line shown on a failed task. */
  errorMessage: z.string().nullable().default(null),
  /** Whether a cloud task was seeded from an earlier thread. */
  referencesPriorConversation: z.boolean().default(false),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  startedAt: isoTimestampSchema.nullable(),
  completedAt: isoTimestampSchema.nullable(),
};

const openTaskStatuses = new Set<TaskStatus>([
  'draft',
  'queued',
  'running',
  'awaiting_approval',
  'paused',
]);

/** Canonical Phase 2 task: exactly one agent plus lifecycle and origin. */
export const taskSchema = z
  .object({
    ...taskFields,
    agentId: idSchema,
    lifecycle: taskLifecycleSchema,
    howStarted: howStartedSchema,
  })
  .strict()
  .superRefine(
    ({ completedAt, howStarted, lifecycle, startedAt, status, triggerProvenance }, context) => {
      if (howStarted !== 'user' && triggerProvenance === null) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Autonomous tasks require trigger provenance',
          path: ['triggerProvenance'],
        });
      }

      const validLifecycle =
        (openTaskStatuses.has(status) && lifecycle === 'open') ||
        (status === 'completed' && (lifecycle === 'delivered' || lifecycle === 'accepted')) ||
        ((status === 'failed' || status === 'canceled') && lifecycle === 'abandoned');
      if (!validLifecycle) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Task status and lifecycle are inconsistent',
          path: ['lifecycle'],
        });
      }

      if ((lifecycle === 'delivered' || lifecycle === 'accepted') !== (completedAt !== null)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Delivered task lifecycle and completedAt must be set together',
          path: ['completedAt'],
        });
      }

      if (
        startedAt !== null &&
        completedAt !== null &&
        Date.parse(completedAt) < Date.parse(startedAt)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Task completion timestamp cannot precede its start timestamp',
          path: ['completedAt'],
        });
      }
    }
  );
export type Task = z.infer<typeof taskSchema>;

/** Longest title an archive row snapshots; keeps a full page under the response cap. */
const ARCHIVED_TITLE_CHARACTERS = 200;
/** Largest archive page a single read returns. */
export const ARCHIVED_TASK_PAGE_LIMIT = 500;

/**
 * A task the user archived — a HIDE, never a delete. Nothing under `tasks`,
 * `task_turns` or `runs` is touched, which is what makes Settings → Archived
 * tasks able to put it back.
 *
 * It carries `title` rather than pointing at one: the archivable set is the
 * MERGE of durable rows over shipped fixture rows, so the Archived page cannot
 * assume the named task is still resolvable and must never fall back to
 * printing a raw id.
 */
export const archivedTaskSchema = z
  .object({
    taskId: idSchema,
    title: z.string().min(1).max(ARCHIVED_TITLE_CHARACTERS),
    archivedAt: isoTimestampSchema,
  })
  .strict();
export type ArchivedTask = z.infer<typeof archivedTaskSchema>;

/** Archive or restore one task. `archived: false` is the restore direction. */
export const setTaskArchivedRequestSchema = z
  .object({
    taskId: idSchema,
    title: z.string().min(1).max(ARCHIVED_TITLE_CHARACTERS),
    archived: z.boolean(),
  })
  .strict();
export type SetTaskArchivedRequest = z.infer<typeof setTaskArchivedRequestSchema>;

/** Both the mutation and the read answer with the whole archive set. */
export const archivedTaskListSchema = z
  .object({ archived: z.array(archivedTaskSchema).max(ARCHIVED_TASK_PAGE_LIMIT) })
  .strict();
export type ArchivedTaskList = z.infer<typeof archivedTaskListSchema>;

const lifecycleForLegacyStatus = (status: TaskStatus): TaskLifecycle => {
  if (status === 'completed') {
    return 'delivered';
  }
  if (status === 'failed' || status === 'canceled') {
    return 'abandoned';
  }
  return 'open';
};

/** One-way parser for persisted Phase 1 records; always emits a canonical task. */
export const legacyTaskSchema = z
  .object({
    ...taskFields,
    outcome: z.string().min(1).nullable().default(null),
    agentId: idSchema.default(DEFAULT_AGENT_ID),
    lifecycle: taskLifecycleSchema.optional(),
    howStarted: howStartedSchema.default('user'),
    triggerProvenance: z.string().min(1).nullable().default(null),
  })
  .strict()
  .transform((task) => ({
    ...task,
    lifecycle: task.lifecycle ?? lifecycleForLegacyStatus(task.status),
  }))
  .pipe(taskSchema);
export type LegacyTaskInput = z.input<typeof legacyTaskSchema>;
