import { z } from 'zod';
import { DEFAULT_AGENT_ID } from './agent.js';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

export const scheduleExecutionModeSchema = z.enum(['standalone', 'continuing']);
export type ScheduleExecutionMode = z.infer<typeof scheduleExecutionModeSchema>;

const cronFieldBounds = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;

const isCronNumber = (value: string, minimum: number, maximum: number): boolean =>
  /^\d+$/.test(value) && Number(value) >= minimum && Number(value) <= maximum;

const isCronSegment = (segment: string, minimum: number, maximum: number): boolean => {
  const [base, step, extra] = segment.split('/');
  if (base === undefined || extra !== undefined) {
    return false;
  }
  if (step !== undefined && (!/^\d+$/.test(step) || Number(step) < 1)) {
    return false;
  }
  if (base === '*') {
    return true;
  }

  const [start, end, extraRange] = base.split('-');
  if (start === undefined || extraRange !== undefined || !isCronNumber(start, minimum, maximum)) {
    return false;
  }
  if (end === undefined) {
    return step === undefined;
  }
  return isCronNumber(end, minimum, maximum) && Number(start) <= Number(end);
};

const isFiveFieldCron = (value: string): boolean => {
  const fields = value.trim().split(/\s+/);
  return (
    fields.length === cronFieldBounds.length &&
    cronFieldBounds.every(([minimum, maximum], index) =>
      fields[index]?.split(',').every((segment) => isCronSegment(segment, minimum, maximum))
    )
  );
};

export const cronExpressionSchema = z.string().refine(isFiveFieldCron, 'Invalid five-field cron');
export type CronExpression = z.infer<typeof cronExpressionSchema>;

const isIanaTimeZone = (value: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
};

export const ianaTimeZoneSchema = z.string().min(1).max(100).refine(isIanaTimeZone);
export type IanaTimeZone = z.infer<typeof ianaTimeZoneSchema>;

export const triggerRateCapSchema = z
  .object({
    maxRuns: nonnegativeSafeIntegerSchema.positive(),
    windowMs: nonnegativeSafeIntegerSchema.positive(),
  })
  .strict();
export type TriggerRateCap = z.infer<typeof triggerRateCapSchema>;

const triggerBaseSchema = z
  .object({
    id: idSchema,
    agentId: idSchema,
    projectId: idSchema.nullable(),
    title: z.string().min(1),
    executionMode: scheduleExecutionModeSchema,
    batchEvents: z.boolean().default(true),
    rateCap: triggerRateCapSchema.nullable().default(null),
    triggerProvenance: z.string().min(1),
    enabled: z.boolean().default(true),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();

export const scheduleTriggerSchema = triggerBaseSchema.extend({
  kind: z.literal('schedule'),
  scheduleId: idSchema,
});
export type ScheduleTrigger = z.infer<typeof scheduleTriggerSchema>;

export const eventTriggerSchema = triggerBaseSchema.extend({
  kind: z.literal('event'),
  connectionId: idSchema,
  eventName: z.string().min(1),
});
export type EventTrigger = z.infer<typeof eventTriggerSchema>;

export const triggerDefSchema = z.discriminatedUnion('kind', [
  scheduleTriggerSchema,
  eventTriggerSchema,
]);
export type TriggerDef = z.infer<typeof triggerDefSchema>;

const scheduleFields = {
  id: idSchema,
  projectId: idSchema.nullable(),
  title: z.string().min(1),
  /**
   * The cadence a REPEATING routine fires on, or null for a one-off.
   *
   * Exactly one of `cron` and `runAt` is set — see {@link scheduleShapeIssue}.
   * A one-off is not a cadence with one occurrence: it is a moment, and the
   * only way to say a moment in five-field cron is to name a minute of a day
   * that comes round again every year.
   */
  cron: cronExpressionSchema.nullable(),
  /**
   * The single moment a ONE-OFF fires at, or null for a repeating routine.
   *
   * An absolute instant, so it survives a time-zone change and needs no
   * cadence arithmetic: a one-off fires once and then turns itself off,
   * keeping its row so the Routines list can show it as done.
   */
  runAt: isoTimestampSchema.nullable().default(null),
  /** Prompt/instructions used to seed each spawned run. */
  prompt: z.string().min(1),
  /** IANA time zone used to interpret the expression. */
  timeZone: ianaTimeZoneSchema.default('UTC'),
  enabled: z.boolean(),
  createdAt: isoTimestampSchema,
  nextRunAt: isoTimestampSchema.nullable(),
  lastRunAt: isoTimestampSchema.nullable(),
  /**
   * When the routine was removed, or null while it still exists.
   *
   * A removed routine keeps its row (a SOFT delete) because its identity
   * outlives it: transcript posts from its runs are authored by this id, and
   * the reader needs a NAME for them long after the routine is gone. Every
   * LIST — the Routines panel, the agent's own `list_schedules` — filters
   * these out; only title and provenance lookups read them.
   */
  deletedAt: isoTimestampSchema.nullable().default(null),
};

/**
 * Why a `cron`/`runAt` pair is not a routine, or null when it is one.
 *
 * Spelled once and shared by every writer — the store, the create request and
 * the edit request — so "a routine repeats OR happens once, never both and
 * never neither" cannot be enforced three different ways. It is a FUNCTION
 * rather than a `.refine` on the schemas because refining them wraps every
 * request in a `ZodEffects` the IPC channel map can no longer serialize a type
 * for; the durable guarantee is the `schedules` table's own CHECK, and this is
 * what turns a violation into a sentence a model can act on.
 */
export function scheduleShapeIssue(shape: {
  readonly cron?: string | null;
  readonly runAt?: string | null;
}): string | null {
  const repeats = shape.cron !== undefined && shape.cron !== null;
  const once = shape.runAt !== undefined && shape.runAt !== null;
  if (repeats && once) return 'A routine either repeats on a cadence or happens once, not both.';
  if (!repeats && !once) return 'A routine needs either a repeating cadence or a single time.';
  return null;
}

/** Canonical Phase 2 schedule with complete execution policy and attribution. */
export const scheduleDefSchema = z
  .object({
    ...scheduleFields,
    agentId: idSchema,
    executionMode: scheduleExecutionModeSchema,
    batchEvents: z.boolean(),
    rateCap: triggerRateCapSchema.nullable(),
    triggerProvenance: z.string().min(1),
  })
  .strict();
export type ScheduleDef = z.infer<typeof scheduleDefSchema>;

/** One-way parser for persisted Phase 1 schedules; always emits a canonical schedule. */
export const legacyScheduleDefSchema = z
  .object({
    ...scheduleFields,
    enabled: z.boolean().default(true),
    agentId: idSchema.default(DEFAULT_AGENT_ID),
    executionMode: scheduleExecutionModeSchema.default('standalone'),
    batchEvents: z.boolean().default(true),
    rateCap: triggerRateCapSchema.nullable().default(null),
    triggerProvenance: z.string().min(1).nullable().optional(),
  })
  .strict()
  .transform((schedule) => ({
    ...schedule,
    triggerProvenance: schedule.triggerProvenance ?? `Started by: ${schedule.title}`,
  }))
  .pipe(scheduleDefSchema);
export type LegacyScheduleDefInput = z.input<typeof legacyScheduleDefSchema>;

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
  cron: cronExpressionSchema,
});
export type ScheduleSuggestion = z.infer<typeof scheduleSuggestionSchema>;
