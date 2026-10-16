import { z } from 'zod';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';
import { howStartedSchema, taskLifecycleSchema } from './task.js';

export const analyticsOriginCountsSchema = z
  .object({
    user: nonnegativeSafeIntegerSchema,
    schedule: nonnegativeSafeIntegerSchema,
    event: nonnegativeSafeIntegerSchema,
  })
  .strict();

export const analyticsCostSchema = z
  .object({
    state: z.enum(['reported', 'estimated', 'unknown']),
    microcents: nonnegativeSafeIntegerSchema.nullable(),
    reportedMicrocents: nonnegativeSafeIntegerSchema.nullable(),
    estimatedMicrocents: nonnegativeSafeIntegerSchema.nullable(),
    unknownCount: nonnegativeSafeIntegerSchema,
  })
  .strict();

export const analyticsAgentSummarySchema = z
  .object({
    agentId: idSchema,
    agentName: z.string().min(1),
    tasksDone: nonnegativeSafeIntegerSchema,
    taskCount: nonnegativeSafeIntegerSchema,
    runCount: nonnegativeSafeIntegerSchema,
    workedMs: nonnegativeSafeIntegerSchema,
    createdCount: nonnegativeSafeIntegerSchema,
    editedCount: nonnegativeSafeIntegerSchema,
    approvalsAsked: nonnegativeSafeIntegerSchema,
    origins: analyticsOriginCountsSchema,
    cost: analyticsCostSchema,
  })
  .strict();
export type AnalyticsAgentSummary = z.infer<typeof analyticsAgentSummarySchema>;

export const analyticsWorkItemSchema = z
  .object({
    taskId: idSchema,
    runId: idSchema,
    routineId: idSchema.nullable().optional(),
    agentId: idSchema,
    title: z.string().min(1),
    lifecycle: taskLifecycleSchema,
    howStarted: howStartedSchema,
    triggerProvenance: z.string().min(1).nullable(),
    startedAt: isoTimestampSchema,
    endedAt: isoTimestampSchema.nullable(),
    workedMs: nonnegativeSafeIntegerSchema,
  })
  .strict();
export type AnalyticsWorkItem = z.infer<typeof analyticsWorkItemSchema>;

export const analyticsReadModelSchema = z
  .object({
    generatedAt: isoTimestampSchema,
    agents: z.array(analyticsAgentSummarySchema).max(1_000),
    recentWork: z.array(analyticsWorkItemSchema).max(1_000),
  })
  .strict();
export type AnalyticsReadModel = z.infer<typeof analyticsReadModelSchema>;
