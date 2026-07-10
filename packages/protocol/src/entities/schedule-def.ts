import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

/** A scheduled task definition (ARCHITECTURE.md §11: schedules table). */
export const scheduleDefSchema = z.object({
  id: idSchema,
  projectId: idSchema.nullable(),
  title: z.string().min(1),
  /** Cron expression driving the schedule. */
  cron: z.string().min(1),
  /** Prompt/instructions used to seed each spawned run. */
  prompt: z.string().min(1),
  enabled: z.boolean().default(true),
  createdAt: isoTimestampSchema,
  nextRunAt: isoTimestampSchema.nullable(),
  lastRunAt: isoTimestampSchema.nullable(),
});

export type ScheduleDef = z.infer<typeof scheduleDefSchema>;
