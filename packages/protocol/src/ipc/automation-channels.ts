import { z } from 'zod';
import {
  automationInboxItemSchema,
  automationListSchema,
  createEventTriggerRequestSchema,
  createScheduleRequestSchema,
  deleteAutomationRequestSchema,
  deleteAutomationResultSchema,
  markAutomationInboxReadRequestSchema,
  scheduleDefSchema,
  setAutomationEnabledRequestSchema,
  setAutomationEnabledResultSchema,
  triggerDefSchema,
} from '../entities/index.js';
import { publicResponseSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { routineChannel } from './routine-channel.js';

/**
 * The `automation` namespace — W6's durable scheduler and its hermetic
 * external-event ingress surface.
 *
 * Lifted out of `channel-map.ts` unchanged, for the reason that file's other
 * extractions were made: it is on the line-ceiling grandfather list, so a
 * namespace that already stands on its own pays for what a later wave adds
 * beside it. Nothing about the channels changed — same names, same schemas, same
 * position in `channelMap`.
 */

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

export const automationChannels = {
  routine: routineChannel,
  list: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(automationListSchema),
  }),
  createSchedule: defineChannel({
    request: requestCap(createScheduleRequestSchema, 'Create-schedule request'),
    response: publicResponseSchema(z.object({ schedule: scheduleDefSchema }).strict()),
  }),
  createEventTrigger: defineChannel({
    request: requestCap(createEventTriggerRequestSchema, 'Create-event-trigger request'),
    response: publicResponseSchema(z.object({ trigger: triggerDefSchema }).strict()),
  }),
  markInboxRead: defineChannel({
    request: requestCap(markAutomationInboxReadRequestSchema, 'Mark-work-read request'),
    response: publicResponseSchema(z.object({ item: automationInboxItemSchema }).strict()),
  }),
  /** Pause/resume: the persisted flag the claim filter and admission gate read. */
  setEnabled: defineChannel({
    request: requestCap(setAutomationEnabledRequestSchema, 'Set-automation-enabled request'),
    response: publicResponseSchema(setAutomationEnabledResultSchema),
  }),
  delete: defineChannel({
    request: requestCap(deleteAutomationRequestSchema, 'Delete-automation request'),
    response: publicResponseSchema(deleteAutomationResultSchema),
  }),
} as const;
