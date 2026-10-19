import { z } from 'zod';
import { runtimeIdSchema } from '../runtime/limits.js';
import { isoTimestampSchema } from './common.js';

const money = z.number().int().nonnegative().safe();
/** Leave room for task/envelope nodes within the utility transport's JSON and byte caps. */
export const TASK_USAGE_SUBJECT_LIMIT = 2000;
/** Settled charges and live holds are disjoint. USD 1 = 100,000,000 microcents. */
export const creditUsageTotalsSchema = z
  .object({
    attempts: money,
    pendingAttempts: money,
    estimatedAttempts: money,
    unmeteredAttempts: money,
    chargedMicrocents: money,
    measuredMicrocents: money,
    estimatedMicrocents: money,
    reservedMicrocents: money,
  })
  .strict()
  .superRefine((value, context) => {
    if (
      BigInt(value.chargedMicrocents) !==
        BigInt(value.measuredMicrocents) + BigInt(value.estimatedMicrocents) ||
      value.pendingAttempts + value.unmeteredAttempts + value.estimatedAttempts > value.attempts
    )
      context.addIssue({ code: 'custom', message: 'Usage totals disagree' });
  });
export type CreditUsageTotals = z.infer<typeof creditUsageTotalsSchema>;

export const accountSubjectUsageRequestSchema = z
  .object({ runIds: z.array(runtimeIdSchema).min(1).max(200) })
  .strict()
  .refine((value) => new Set(value.runIds).size === value.runIds.length, 'Duplicate subject');

export const accountSubjectUsageSchema = z
  .object({
    version: z.literal(1),
    accountId: runtimeIdSchema,
    currency: z.literal('USD'),
    unit: z.literal('usd-microcents'),
    observedAt: isoTimestampSchema,
    subjects: z
      .array(
        z
          .object({
            runId: runtimeIdSchema,
            totals: creditUsageTotalsSchema,
          })
          .strict()
      )
      .max(200),
  })
  .strict()
  .refine(
    (value) => new Set(value.subjects.map((row) => row.runId)).size === value.subjects.length,
    'Duplicate usage subject'
  );
export type AccountSubjectUsage = z.infer<typeof accountSubjectUsageSchema>;

export const taskUsageRequestSchema = z
  .object({
    taskIds: z.array(runtimeIdSchema).min(1).max(50),
  })
  .strict()
  .refine((value) => new Set(value.taskIds).size === value.taskIds.length, 'Duplicate task');
export type TaskUsageRequest = z.infer<typeof taskUsageRequestSchema>;

/** Private utility-to-main mapping: includes runtime runs and durable closing-note runs. */
export const taskUsageSubjectsSchema = z
  .object({
    tasks: z
      .array(
        z
          .object({
            taskId: runtimeIdSchema,
            botId: runtimeIdSchema,
            runIds: z.array(runtimeIdSchema).max(TASK_USAGE_SUBJECT_LIMIT),
          })
          .strict()
      )
      .max(50),
  })
  .strict()
  .superRefine((value, context) => {
    const ids = value.tasks.flatMap((task) => task.runIds);
    if (
      ids.length > TASK_USAGE_SUBJECT_LIMIT ||
      new Set(value.tasks.map((task) => task.taskId)).size !== value.tasks.length ||
      new Set(ids).size !== ids.length
    )
      context.addIssue({ code: 'custom', message: 'Duplicate or oversized task subject mapping' });
  });
export type TaskUsageSubjects = z.infer<typeof taskUsageSubjectsSchema>;

export const taskUsageSchema = z
  .object({
    version: z.literal(1),
    accountId: runtimeIdSchema,
    currency: z.literal('USD'),
    unit: z.literal('usd-microcents'),
    observedAt: isoTimestampSchema,
    tasks: z
      .array(
        z
          .object({
            taskId: runtimeIdSchema,
            botId: runtimeIdSchema,
            totals: creditUsageTotalsSchema,
            /** Null if no recorded calls, historical unmetered calls, or calls still pending. */
            totalMicrocents: money.nullable(),
            estimated: z.boolean(),
          })
          .strict()
      )
      .max(50),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.tasks.map((task) => task.taskId)).size !== value.tasks.length)
      context.addIssue({ code: 'custom', message: 'Duplicate task usage' });
    for (const row of value.tasks) {
      const complete =
        row.totals.attempts > 0 &&
        row.totals.pendingAttempts === 0 &&
        row.totals.unmeteredAttempts === 0;
      if (
        row.totalMicrocents !== (complete ? row.totals.chargedMicrocents : null) ||
        row.estimated !== row.totals.estimatedAttempts > 0
      )
        context.addIssue({ code: 'custom', message: 'Task total disagrees with recorded usage' });
    }
  });
export type TaskUsage = z.infer<typeof taskUsageSchema>;

export function sumCreditUsageTotals(values: readonly CreditUsageTotals[]): CreditUsageTotals {
  const sum = (key: keyof CreditUsageTotals) =>
    Number(values.reduce((total, value) => total + BigInt(value[key]), 0n));
  return creditUsageTotalsSchema.parse({
    attempts: sum('attempts'),
    pendingAttempts: sum('pendingAttempts'),
    estimatedAttempts: sum('estimatedAttempts'),
    unmeteredAttempts: sum('unmeteredAttempts'),
    chargedMicrocents: sum('chargedMicrocents'),
    measuredMicrocents: sum('measuredMicrocents'),
    estimatedMicrocents: sum('estimatedMicrocents'),
    reservedMicrocents: sum('reservedMicrocents'),
  });
}
