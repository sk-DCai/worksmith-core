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
    cron: cronExpressionSchema,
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

export const automationListSchema = z
  .object({
    schedules: z.array(scheduleDefSchema).max(1_000),
    triggers: z.array(triggerDefSchema).max(1_000),
    inbox: z.array(automationInboxItemSchema).max(1_000),
  })
  .strict();
export type AutomationList = z.infer<typeof automationListSchema>;

export const taskLifecycleUpdateRequestSchema = z
  .object({ taskId: idSchema, lifecycle: z.enum(['accepted', 'abandoned']) })
  .strict();
export type TaskLifecycleUpdateRequest = z.infer<typeof taskLifecycleUpdateRequestSchema>;
