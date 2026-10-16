import { z } from 'zod';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';
import { howStartedSchema } from './task.js';

const microcentsPerCent = 1_000_000;
const maximumSafeCostCents = Math.floor(Number.MAX_SAFE_INTEGER / microcentsPerCent);
const hasMicrocentPrecision = (value: number): boolean => {
  const scaledValue = value * microcentsPerCent;
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(scaledValue));
  const candidateMicrocents = [Math.floor(scaledValue), Math.ceil(scaledValue)];
  return candidateMicrocents.some(
    (candidate) =>
      Number.isSafeInteger(candidate) &&
      Math.abs(scaledValue - candidate) <= tolerance &&
      Object.is(candidate / microcentsPerCent, value)
  );
};
const costEstimateCentsSchema = z
  .number()
  .finite()
  .nonnegative()
  .max(maximumSafeCostCents)
  .refine(hasMicrocentPrecision, {
    message: 'Cost estimate supports at most six decimal places of sub-cent precision',
  });

export const runSchema = z
  .object({
    id: idSchema,
    taskId: idSchema,
    routineId: idSchema.nullable().optional(),
    agentId: idSchema,
    agentSnapshotRef: z.string().min(1),
    startedAt: isoTimestampSchema,
    endedAt: isoTimestampSchema.nullable(),
    workedMs: nonnegativeSafeIntegerSchema,
    stepCount: nonnegativeSafeIntegerSchema,
    howStarted: howStartedSchema,
    triggerProvenance: z.string().min(1).nullable().default(null),
    modelId: z.string().min(1),
    /** Estimated cost in cents, with up to six decimal places of sub-cent precision. */
    costEstimateCents: costEstimateCentsSchema,
  })
  .superRefine(({ endedAt, howStarted, startedAt, triggerProvenance }, context) => {
    if (howStarted !== 'user' && triggerProvenance === null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Autonomous runs require trigger provenance',
        path: ['triggerProvenance'],
      });
    }
    if (endedAt !== null && Date.parse(endedAt) < Date.parse(startedAt)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Run end timestamp cannot precede its start timestamp',
        path: ['endedAt'],
      });
    }
  });
export type Run = z.infer<typeof runSchema>;
