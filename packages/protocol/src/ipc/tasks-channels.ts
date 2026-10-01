import { z } from 'zod';
import {
  appendTaskTurnRequestSchema,
  archivedTaskListSchema,
  setTaskArchivedRequestSchema,
  TASK_TURN_LIMITS,
  taskEffectResolutionRequestSchema,
  taskLifecycleUpdateRequestSchema,
  taskSchema,
  taskStepListRequestSchema,
  taskStepPageSchema,
  taskTurnSchema,
  taskUncertainEffectSchema,
} from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { requestCap } from './channel-schemas.js';

/**
 * Task lifecycle mutations stay utility-owned and independently validated.
 *
 * `list`, `listTurns`, and `appendTurn` are the DURABLE task read path. The
 * renderer used to re-seed its task list from the recorded fixtures on every
 * boot, so a live task disappeared on restart and deep-linking its id landed
 * on "This task can't be opened right now" even though the run was durable
 * (live E2E 2026-07-31). These read the same utility-owned tables every other
 * surface reads; main only proxies (ADDENDUM #7).
 */
const tasksChannelDefinitions = {
  updateLifecycle: defineChannel({
    request: requestCap(taskLifecycleUpdateRequestSchema, 'Task-lifecycle request'),
    response: publicResponseSchema(z.object({ task: taskSchema }).strict()),
  }),
  list: defineChannel({
    request: requestCap(
      z
        .object({
          projectId: runtimeIdSchema.nullable(),
          taskIds: z.array(runtimeIdSchema).min(1).max(50).optional(),
        })
        .strict(),
      'Task-list request'
    ),
    response: publicResponseSchema(
      z
        .object({
          tasks: z.array(taskSchema).max(1_000),
          /**
           * True when the reply left tasks out: the newest window stops at
           * 1,000 tasks or before the reply would pass the response cap,
           * whichever comes first (TASKS-CAP-1). Absent when nothing was left
           * out. Older tasks stay readable by id.
           */
          hasOlder: z.boolean().optional(),
        })
        .strict()
    ),
  }),
  listTurns: defineChannel({
    request: requestCap(z.object({ taskId: runtimeIdSchema }).strict(), 'Task-turn-list request'),
    response: publicResponseSchema(
      z.object({ turns: z.array(taskTurnSchema).max(TASK_TURN_LIMITS.turnsPerTask) }).strict()
    ),
  }),
  listSteps: defineChannel({
    request: requestCap(taskStepListRequestSchema, 'Task-step-list request'),
    response: publicResponseSchema(taskStepPageSchema),
  }),
  appendTurn: defineChannel({
    request: requestCap(appendTaskTurnRequestSchema, 'Task-turn-append request'),
    response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
  }),
  /**
   * Archive or restore one task, and read the archive back.
   *
   * "Archive task" was offered from four places — the sidebar hover icon, two
   * task-header menus and the project menu — and every one of them was a
   * silent no-op with nothing behind it (F-17). These are the missing far
   * side. Both answer with the WHOLE archive set so the renderer's hidden-ids
   * state matches the server after a mutation without a second round trip.
   */
  setArchived: defineChannel({
    request: requestCap(setTaskArchivedRequestSchema, 'Task-archive request'),
    response: publicResponseSchema(archivedTaskListSchema),
  }),
  listArchived: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(archivedTaskListSchema),
  }),
  /**
   * L1-8b: re-queue an interrupted task's run. Refused with `not_interrupted`
   * when there is nothing to continue (a second Continue included), and with
   * `effect_unresolved` while the person has not said whether an action
   * happened.
   */
  continue: defineChannel({
    request: requestCap(z.object({ taskId: runtimeIdSchema }).strict(), 'Task-continue request'),
    response: publicResponseSchema(z.object({ runId: runtimeIdSchema }).strict()),
  }),
  /**
   * L1-8b: the person says whether one uncertain action happened. The same
   * answer again succeeds; a different one is refused with `conflict`.
   */
  resolveEffect: defineChannel({
    request: requestCap(taskEffectResolutionRequestSchema, 'Task-effect-resolution request'),
    response: publicResponseSchema(z.object({ resolved: z.literal(true) }).strict()),
  }),
  /** L1-8b: the actions a task can't tell happened, oldest first. */
  listUncertainEffects: defineChannel({
    request: requestCap(
      z.object({ taskId: runtimeIdSchema }).strict(),
      'Task-uncertain-effects request'
    ),
    response: publicResponseSchema(
      z.object({ effects: z.array(taskUncertainEffectSchema).max(100) }).strict()
    ),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const tasksChannels: Readonly<typeof tasksChannelDefinitions> = tasksChannelDefinitions;
