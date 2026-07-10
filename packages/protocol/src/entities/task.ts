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

/** A unit of agent work (ARCHITECTURE.md §11: tasks table). */
export const taskSchema = z.object({
  id: idSchema,
  projectId: idSchema.nullable(),
  title: z.string().min(1),
  status: taskStatusSchema,
  /** Reference to the Workflow DevKit run that backs this task, if started. */
  worldRunRef: z.string().nullable(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  startedAt: isoTimestampSchema.nullable(),
  completedAt: isoTimestampSchema.nullable(),
});

export type Task = z.infer<typeof taskSchema>;
