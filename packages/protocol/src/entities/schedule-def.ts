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

/**
 * A suggested scheduled task shown on the Scheduled page (design-reference §06
 * Part A). Each row = colored leading icon + name + inline schedule label +
 * description; the icon swaps to a gray "+" on hover.
 */
export const scheduleSuggestionIconSchema = z.enum(['bell', 'note', 'doc-search']);
export type ScheduleSuggestionIcon = z.infer<typeof scheduleSuggestionIconSchema>;

export const scheduleSuggestionAccentSchema = z.enum(['blue', 'purple', 'green']);
export type ScheduleSuggestionAccent = z.infer<typeof scheduleSuggestionAccentSchema>;

export const scheduleSuggestionSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  icon: scheduleSuggestionIconSchema,
  accent: scheduleSuggestionAccentSchema,
  /** Human-readable cadence, e.g. "Weekdays at 8:00". */
  scheduleLabel: z.string().min(1),
  description: z.string().min(1),
  /** Cron expression the suggestion would create when accepted. */
  cron: z.string().min(1),
});
export type ScheduleSuggestion = z.infer<typeof scheduleSuggestionSchema>;
