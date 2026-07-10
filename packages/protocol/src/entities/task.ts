import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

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

/** A unit of agent work (ARCHITECTURE.md §11: tasks table). */
export const taskSchema = z.object({
  id: idSchema,
  projectId: idSchema.nullable(),
  title: z.string().min(1),
  status: taskStatusSchema,
  kind: taskKindSchema.default('local'),
  workflow: taskWorkflowSchema.default('default'),
  /** Reference to the Workflow DevKit run that backs this task, if started. */
  worldRunRef: z.string().nullable(),
  /** True when the user pinned the task (design-reference §01 Pinned). */
  pinned: z.boolean().default(false),
  /**
   * Muted/dimmed preview variant in the sidebar (design-reference §01 §6:
   * "Implement WiFi sensing" renders dimmed).
   */
  dimmed: z.boolean().default(false),
  /**
   * Human-readable duration for a manually-stopped task, e.g. "26m 33s"
   * (design-reference §07 B: "You stopped after 26m 33s"). Null unless stopped.
   */
  stoppedAfter: z.string().nullable().default(null),
  /**
   * Redacted error line shown in the pink banner on a failed cloud task, e.g.
   * "Provided git ref codex/back-end-fixes does not exist" (design-reference §07 E3).
   */
  errorMessage: z.string().nullable().default(null),
  /**
   * Provenance annotation shown under the user chip when a cloud task was seeded
   * from an earlier thread (design-reference §07 E4).
   */
  referencesPriorConversation: z.boolean().default(false),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  startedAt: isoTimestampSchema.nullable(),
  completedAt: isoTimestampSchema.nullable(),
});

export type Task = z.infer<typeof taskSchema>;
