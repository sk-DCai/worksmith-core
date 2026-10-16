import { z } from 'zod';
import { idSchema, isoTimestampSchema } from '../entities/common.js';
import { generationSchema, runtimeIdSchema, uiSequenceSchema } from './limits.js';
import { runRetrySchema } from './retry-eligibility.js';

export const runStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_for_approval',
  'waiting_for_credit',
  'reconciling',
  'outcome_unknown',
  'completed',
  'failed',
  'cancelled',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const terminalRunStatusSchema = z.enum(['completed', 'failed', 'cancelled']);

export const resumableRunStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_for_approval',
  'waiting_for_credit',
  'reconciling',
  'outcome_unknown',
]);
export type ResumableRunStatus = z.infer<typeof resumableRunStatusSchema>;

export const runtimeRunSchema = z
  .object({
    runId: runtimeIdSchema,
    taskId: runtimeIdSchema,
    inputMessageId: runtimeIdSchema,
    status: runStatusSchema,
    generation: generationSchema,
    lastSequence: uiSequenceSchema.nullable(),
    cancelRequested: z.boolean(),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
    retry: runRetrySchema.optional(),
    retryOfRunId: runtimeIdSchema.nullable().optional(),
    routineId: idSchema.nullable().optional(),
  })
  .strict();
export type RuntimeRun = z.infer<typeof runtimeRunSchema>;
