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

/**
 * Why a run's work counts as a TASK (CONTRACTS §4 / INTENT Decided §3.23).
 *
 * The vocabulary lives here, not in `agent-core`, because three layers need the
 * same words: the policy that decides (`agent-core/task-promotion`), the store
 * that records the decision (`task_promotion_candidates.reasons_json`), and the
 * surfaces that read it. One enum, so a reason cannot mean two things.
 */
export const taskPromotionReasonSchema = z.enum([
  'external_trigger',
  'user_explicit',
  'subtask',
  'approval_gate',
  'artifact_produced',
  'tool_finished',
]);
export type TaskPromotionReason = z.infer<typeof taskPromotionReasonSchema>;

/**
 * Whether a durable work unit is a TASK yet.
 *
 * `reserved` — a run happened and was logged, but nothing material came of it
 * (the shape a plain chat reply settles in). `promoted` — the run wrote a file,
 * reached an approval gate, touched a connected app, or produced an artifact.
 * `discarded` — settled with nothing material, and nothing can add to it.
 *
 * Only `promoted` rows are TASKS. Every row, whatever its promotion, keeps its
 * complete log: "not every run leaves a task; every run leaves a log."
 */
export const taskPromotionSchema = z.enum(['reserved', 'promoted', 'discarded']);
export type TaskPromotion = z.infer<typeof taskPromotionSchema>;

/**
 * What BORE a run, for the provenance label a task row and a log entry wear.
 *
 * Distinct from {@link HowStarted}, which only knows `user | schedule | event`
 * — three words for five origins, so an agent-to-agent delivery and a Composio
 * webhook were both "started by event" on screen. Resolved from durable rows
 * (`a2a_thread_tasks`, `channel_lane_tasks`, `schedule_claims`,
 * `trigger_batches`), never from provenance prose.
 */
export const taskOriginSchema = z.enum([
  'chat',
  'schedule',
  'trigger',
  'agent',
  'channel',
  'delegated',
]);
export type TaskOrigin = z.infer<typeof taskOriginSchema>;

const TASK_ORIGIN_LABELS: Readonly<Record<TaskOrigin, string>> = {
  chat: 'Chat',
  schedule: 'Scheduled',
  trigger: 'Triggered',
  agent: 'From another agent',
  channel: 'From a channel',
  delegated: 'Delegated task',
};

/** The words a surface prints for an origin. Sentence case, never a token. */
export function taskOriginLabel(origin: TaskOrigin): string {
  return TASK_ORIGIN_LABELS[origin];
}

/**
 * The same fact as a clause, for the Log's run line — which reads as a sentence
 * ("4 steps · started by a schedule") rather than as a badge, so the label form
 * would land there as a fragment.
 */
const TASK_ORIGIN_PHRASES: Readonly<Record<TaskOrigin, string>> = {
  chat: 'started from a chat',
  schedule: 'started by a schedule',
  trigger: 'started by a trigger',
  agent: 'started by another agent',
  channel: 'started from a channel',
  delegated: 'started as delegated work',
};

export function taskOriginPhrase(origin: TaskOrigin): string {
  return TASK_ORIGIN_PHRASES[origin];
}

/** The origin a row falls back to when no durable arrangement claims it. */
export function taskOriginForHowStarted(howStarted: HowStarted): TaskOrigin {
  return howStarted === 'schedule' ? 'schedule' : howStarted === 'event' ? 'trigger' : 'chat';
}

/**
 * L1-8b: why a task's run is interrupted. `recovery-limit`: it was resumed
 * three times without getting further. `uncertain-effect`: it can't tell
 * whether one of its actions happened. `step-limit` (RT-3): it used its step
 * allowance without finishing; Continue grants another. `step-preparation`
 * (RUN-END-2): its last step committed but the next could not be prepared.
 */
export const taskInterruptionSchema = z.enum([
  'recovery-limit',
  'uncertain-effect',
  'step-limit',
  'step-preparation',
]);
export type TaskInterruption = z.infer<typeof taskInterruptionSchema>;

/**
 * L1-8b: what a task waits on, in precedence order: when several hold, the
 * first wins (reconciliation > approval > answer > colleague > child-task).
 * `colleague` is defined for a later card and unused today.
 */
export const TASK_WAIT_KINDS = [
  'reconciliation',
  'approval',
  'credit',
  'answer',
  'colleague',
  'child-task',
] as const;
export const taskWaitKindSchema = z.enum(TASK_WAIT_KINDS);
export type TaskWaitKind = z.infer<typeof taskWaitKindSchema>;

/** The one wait a task shows; `resolvedAt` is always null while it is shown. */
export const taskWaitingForSchema = z
  .object({
    kind: taskWaitKindSchema,
    subject: z.string().min(1).max(500),
    since: isoTimestampSchema,
    resolvedAt: z.null(),
  })
  .strict();
export type TaskWaitingFor = z.infer<typeof taskWaitingForSchema>;

/** L1-8b: one action a task can't tell happened (C1 `uncertain`), in the person's words. */
export const taskUncertainEffectSchema = z
  .object({
    intentId: z.string().min(1).max(512),
    kind: z.enum(['message', 'app-call', 'file-write', 'code']),
    target: z.string().min(1).max(2_000),
    at: isoTimestampSchema,
  })
  .strict();
export type TaskUncertainEffect = z.infer<typeof taskUncertainEffectSchema>;

/** L1-8b: the person's answer about one uncertain action. */
export const taskEffectResolutionRequestSchema = z
  .object({
    intentId: z.string().min(1).max(512),
    resolution: z.enum(['happened', 'did-not-happen']),
    note: z.string().min(1).max(500).optional(),
  })
  .strict();
export type TaskEffectResolutionRequest = z.infer<typeof taskEffectResolutionRequestSchema>;

const taskFields = {
  id: idSchema,
  routineId: idSchema.nullable().optional(),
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
  /**
   * A bounded, model-written closing note for the newest eligible terminal run.
   * Null covers BYOK-only use and any refused or uncertain digest. Absent covers
   * callers and fixtures created before this additive field existed.
   */
  closingNote: z.string().max(1_500).nullable().optional(),
  /**
   * Whether the agent is holding a QUESTION this task cannot move past until
   * the user answers it (`tasks.awaiting_answer`).
   *
   * It cannot be read off {@link status}: a resolved `ask_user` ends the turn,
   * so the run settles `completed` and the task reads "Done" while the card sits
   * there unanswered. OPTIONAL, and absent means "not waiting" — a fixture row
   * and a row projected before this column existed carry no flag, and painting
   * them amber would be the worse failure. Read it through
   * {@link taskAwaitsAnswer}, never bare.
   */
  awaitingAnswer: z.boolean().optional(),
  /**
   * L1-8b: the ONE thing this task is waiting on, or null when it waits on
   * nothing. Absent reads as null (rows projected before the field existed).
   * See {@link taskWaitingForSchema} for the kinds and their precedence.
   */
  waitingFor: taskWaitingForSchema.nullable().optional(),
  /**
   * L1-8b: why the task's run is INTERRUPTED (parked for the person to settle,
   * then Continue), or null when it is not. The recovery panel and Continue key
   * on this reason, never on a bare `paused` status. Absent reads as null.
   */
  interruption: taskInterruptionSchema.nullable().optional(),
  /**
   * Whether this work unit has earned the name TASK (CONTRACTS §4), joined on
   * by `projectTasks` from `task_promotion_candidates` plus the live material
   * evidence beside it. OPTIONAL, and absent means `promoted`: a fixture row
   * and a row written before the promotion seam existed have no candidate to
   * read, and hiding a user's own history over a missing join row would be the
   * worse failure. Read it through {@link taskIsPromoted}, never bare.
   */
  promotion: taskPromotionSchema.optional(),
  /**
   * What bore the run, resolved from the durable arrangement that claims the
   * task. Absent falls back to {@link taskOriginForHowStarted}; read it through
   * {@link taskOrigin}.
   */
  origin: taskOriginSchema.optional(),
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

/**
 * Is this work unit a TASK? The one predicate every task surface filters on, so
 * "not everything is a task" cannot mean two things on two screens. An absent
 * promotion is a task — see the field's note.
 */
export function taskIsPromoted(task: Pick<Task, 'promotion'>): boolean {
  return (task.promotion ?? 'promoted') === 'promoted';
}

/**
 * Is this task holding a question for the user? The one predicate behind every
 * amber surface while an `ask_user` card is unanswered, so "needs you" cannot
 * mean two things on two screens. An absent flag is not waiting — see the
 * field's note.
 */
export function taskAwaitsAnswer(task: Pick<Task, 'awaitingAnswer'>): boolean {
  return task.awaitingAnswer === true;
}

/**
 * The line a task carries when its newest run was admitted but NEVER STARTED
 * (D-4, 2026-09-17): the product `runs` row was written and no runtime run ever
 * followed it — the app stopped in the gap. Written by the runtime's startup
 * reconciliation onto `tasks.error_message`; read by the transcript, which
 * shows it on the ordinary failed-start card with its retry rather than as a
 * run failure. One string in one place so the two processes cannot drift; read
 * it through {@link taskFailedToStart}, never by comparing prose elsewhere.
 *
 * Voice: plain English, no machinery named, ends with what to do — the same
 * rules as every other failure note.
 */
export const TASK_START_FAILURE_NOTE =
  'This run never started — the app stopped before it could begin. Nothing more will happen on its own.';

/**
 * Did this task's newest run fail to START? True only for a failed row carrying
 * {@link TASK_START_FAILURE_NOTE}; a run that started and then failed is a
 * different fact and keeps its own words.
 */
export function taskFailedToStart(task: Pick<Task, 'status' | 'errorMessage'>): boolean {
  return task.status === 'failed' && task.errorMessage === TASK_START_FAILURE_NOTE;
}

/** The origin a task row and its log entries are labelled with. */
export function taskOrigin(task: Pick<Task, 'origin' | 'howStarted'>): TaskOrigin {
  return task.origin ?? taskOriginForHowStarted(task.howStarted);
}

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
