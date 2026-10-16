import { z } from 'zod';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';
import {
  cronExpressionSchema,
  ianaTimeZoneSchema,
  scheduleDefSchema,
  scheduleExecutionModeSchema,
  triggerDefSchema,
  triggerRateCapSchema,
} from './schedule-def.js';

/** Maximum rate window W6 can safely subtract from every supported runtime date. */
export const AUTOMATION_RATE_WINDOW_MAX_MS = 365 * 24 * 60 * 60 * 1_000;
export const operationalTriggerRateCapSchema = triggerRateCapSchema.extend({
  windowMs: nonnegativeSafeIntegerSchema.positive().max(AUTOMATION_RATE_WINDOW_MAX_MS),
});

export const eventPayloadValueSchema = z.union([
  z.string().max(4_096),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const sensitiveEventKey = /secret|signature|authorization|credential|api[_ -]?key|token/iu;
export const eventPayloadSchema = z
  .record(z.string().min(1).max(128), eventPayloadValueSchema)
  .refine((payload) => Object.keys(payload).every((key) => !sensitiveEventKey.test(key)));
export type EventPayload = z.infer<typeof eventPayloadSchema>;

export const createScheduleRequestSchema = z
  .object({
    title: z.string().min(1).max(200),
    /** Exactly one of `cron` and `runAt` — see {@link scheduleShapeIssue}. */
    cron: cronExpressionSchema.optional(),
    runAt: isoTimestampSchema.optional(),
    prompt: z.string().min(1).max(65_536),
    timeZone: ianaTimeZoneSchema.default('UTC'),
    agentId: idSchema,
    projectId: idSchema.nullable().default(null),
    executionMode: scheduleExecutionModeSchema.default('standalone'),
    rateCap: operationalTriggerRateCapSchema.nullable().default(null),
    enabled: z.boolean().default(true),
  })
  .strict();
export type CreateScheduleRequest = z.infer<typeof createScheduleRequestSchema>;

/**
 * Edit one existing schedule in place. Every field is optional — absent means
 * "keep what the row has" — so a cadence change ("make it every 5 minutes")
 * does not have to restate the prompt, and a rename does not touch the
 * timetable. `rateCap` distinguishes absent (keep the cap) from an explicit
 * `null` (clear it). `id` addresses the SCHEDULE row; the paired trigger row
 * moves in the same transaction (see `updateSchedule` in `@worksmith/db`), for
 * the same reason `setEnabled` moves both. Deliberately NO `executionMode`:
 * flipping continuing ↔ standalone changes which task future firings bind to,
 * which is a different routine's identity, not an edit of this one.
 */
export const updateScheduleRequestSchema = z
  .object({
    id: idSchema,
    title: z.string().min(1).max(200).optional(),
    /**
     * The two shapes a routine can move BETWEEN as well as within: naming one
     * clears the other, so "make that daily" and "make that a one-off at 7:45"
     * are both an edit rather than a delete-and-recreate. Naming both is the
     * one thing a routine cannot be.
     */
    cron: cronExpressionSchema.optional(),
    runAt: isoTimestampSchema.optional(),
    prompt: z.string().min(1).max(65_536).optional(),
    timeZone: ianaTimeZoneSchema.optional(),
    rateCap: operationalTriggerRateCapSchema.nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export type UpdateScheduleRequest = z.infer<typeof updateScheduleRequestSchema>;

export const createEventTriggerRequestSchema = z
  .object({
    title: z.string().min(1).max(200),
    connectionId: idSchema,
    eventName: z.string().min(1).max(200),
    prompt: z.string().min(1).max(65_536),
    agentId: idSchema,
    projectId: idSchema.nullable().default(null),
    executionMode: scheduleExecutionModeSchema.default('standalone'),
    batchEvents: z.boolean().default(true),
    batchWindowMs: nonnegativeSafeIntegerSchema.positive().max(300_000).default(1_000),
    batchMaxCount: nonnegativeSafeIntegerSchema.positive().max(100).default(25),
    rateCap: operationalTriggerRateCapSchema.nullable().default(null),
    enabled: z.boolean().default(true),
  })
  .strict();
export type CreateEventTriggerRequest = z.infer<typeof createEventTriggerRequestSchema>;

export const externalEventDeliverySchema = z
  .object({
    triggerId: idSchema,
    deliveryId: z.string().min(1).max(256),
    occurredAt: isoTimestampSchema,
    payload: eventPayloadSchema,
  })
  .strict();
export type ExternalEventDelivery = z.infer<typeof externalEventDeliverySchema>;

export const eventIngressResultSchema = z
  .object({
    outcome: z.enum(['accepted', 'duplicate', 'disabled', 'unknown_trigger']),
    receiptId: idSchema.nullable(),
    batchId: idSchema.nullable(),
  })
  .strict();
export type EventIngressResult = z.infer<typeof eventIngressResultSchema>;

export const automationInboxItemSchema = z
  .object({
    id: idSchema,
    taskId: idSchema,
    runId: idSchema,
    routineId: idSchema.nullable().optional(),
    agentId: idSchema,
    agentName: z.string().min(1).max(200),
    title: z.string().min(1).max(200),
    howStarted: z.enum(['schedule', 'event']),
    triggerProvenance: z.string().min(1).max(500),
    outcome: z.enum(['completed', 'failed', 'stopped']),
    completedAt: isoTimestampSchema,
    readAt: isoTimestampSchema.nullable(),
    unread: z.boolean(),
  })
  .strict();
export type AutomationInboxItem = z.infer<typeof automationInboxItemSchema>;

export const markAutomationInboxReadRequestSchema = z.object({ itemId: idSchema }).strict();
export type MarkAutomationInboxReadRequest = z.infer<typeof markAutomationInboxReadRequestSchema>;

/** Durable disposition recorded by the W6 admission path when work is not admitted. */
export const automationDispositionCodeSchema = z.enum([
  'credit_exhausted',
  'rate_cap',
  'trigger_disabled',
  'agent_unavailable',
  'agent_unknown',
  'agent_paused',
  'credential_unavailable',
  'model_unavailable',
]);
export type AutomationDispositionCode = z.infer<typeof automationDispositionCodeSchema>;

/** Durable state of one fired occurrence (a schedule claim or an event batch). */
export const automationRunStateSchema = z.enum([
  'claimed',
  'admitted',
  'deferred',
  'refused',
  'skipped',
]);
export type AutomationRunState = z.infer<typeof automationRunStateSchema>;

/**
 * The newest durable outcome for one arrangement, so a fired-then-refused
 * occurrence (for example `refused` + `credential_unavailable`) is visible to
 * the renderer instead of being silently swallowed. `arrangementId` is the
 * schedule id for schedule work and the trigger id for event work — the same
 * identity the arrangement carries in {@link automationListSchema}.
 */
export const automationLastRunSchema = z
  .object({
    arrangementId: idSchema,
    arrangementKind: z.enum(['schedule', 'event']),
    state: automationRunStateSchema,
    dispositionCode: automationDispositionCodeSchema.nullable(),
    /** When the outcome was recorded: admission time, else the claim/open time. */
    occurredAt: isoTimestampSchema,
    runtimeRunId: idSchema.nullable(),
    taskId: idSchema,
  })
  .strict();
export type AutomationLastRun = z.infer<typeof automationLastRunSchema>;

export const automationListSchema = z
  .object({
    schedules: z.array(scheduleDefSchema).max(1_000),
    triggers: z.array(triggerDefSchema).max(1_000),
    inbox: z.array(automationInboxItemSchema).max(1_000),
    /** Additive: absent input still parses so pre-existing callers keep working. */
    lastRuns: z.array(automationLastRunSchema).max(2_000).default([]),
  })
  .strict();
export type AutomationList = z.infer<typeof automationListSchema>;

/**
 * Pause/resume for one arrangement. `id` addresses either a schedule or an
 * event trigger; both the schedule row and its paired trigger row move together
 * so the scheduler's claim filter and its admission gate agree.
 */
export const setAutomationEnabledRequestSchema = z
  .object({ id: idSchema, enabled: z.boolean() })
  .strict();
export type SetAutomationEnabledRequest = z.infer<typeof setAutomationEnabledRequestSchema>;

export const setAutomationEnabledResultSchema = z
  .object({ schedule: scheduleDefSchema.nullable(), trigger: triggerDefSchema.nullable() })
  .strict();
export type SetAutomationEnabledResult = z.infer<typeof setAutomationEnabledResultSchema>;

export const deleteAutomationRequestSchema = z.object({ id: idSchema }).strict();
export type DeleteAutomationRequest = z.infer<typeof deleteAutomationRequestSchema>;

export const deleteAutomationResultSchema = z
  .object({
    deletedScheduleId: idSchema.nullable(),
    deletedTriggerId: idSchema.nullable(),
    restore: z
      .object({ restoreToken: idSchema, restoreUntil: z.string().datetime() })
      .strict()
      .optional(),
  })
  .strict();
export type DeleteAutomationResult = z.infer<typeof deleteAutomationResultSchema>;

export const taskLifecycleUpdateRequestSchema = z
  .object({ taskId: idSchema, lifecycle: z.enum(['accepted', 'abandoned']) })
  .strict();
export type TaskLifecycleUpdateRequest = z.infer<typeof taskLifecycleUpdateRequestSchema>;
