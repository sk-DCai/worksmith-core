import { z } from 'zod';
import { updateScheduleRequestSchema } from '../entities/automation.js';
import { scheduleDefSchema } from '../entities/schedule-def.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';

const patch = updateScheduleRequestSchema
  .omit({ id: true, enabled: true })
  .extend({
    agentId: runtimeIdSchema.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    prompt: z.string().trim().min(1).max(65_536).optional(),
  })
  .refine(
    (value) =>
      Object.keys(value).length > 0 && !(value.cron !== undefined && value.runAt !== undefined),
    { message: 'Choose one schedule shape and at least one change' }
  );
const base = { id: runtimeIdSchema };
const attempt = z
  .object({
    id: runtimeIdSchema,
    state: z.enum(['claimed', 'admitted', 'deferred', 'refused', 'skipped']),
    reasonCode: z.string().nullable(),
    reason: z.string().min(1).max(512),
    occurredAt: z.string().datetime(),
    runtimeRunId: runtimeIdSchema.nullable(),
    productRunId: runtimeIdSchema.nullable(),
    taskId: runtimeIdSchema.nullable(),
    manual: z.boolean(),
  })
  .strict();

/** One sheet read and its guarded edits. The revision is opaque; retain it unchanged when saving. */
export const routineChannel = defineChannel({
  request: z.discriminatedUnion('action', [
    z.object({ ...base, action: z.literal('get') }).strict(),
    z.object({ ...base, action: z.literal('restore'), restoreToken: runtimeIdSchema }).strict(),
    z
      .object({
        ...base,
        action: z.literal('edit'),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
        patch,
      })
      .strict(),
    z.object({ ...base, action: z.literal('run_now'), clientRequestId: runtimeIdSchema }).strict(),
  ]),
  response: publicResponseSchema(
    z
      .object({
        schedule: scheduleDefSchema,
        revision: z.string(),
        history: z.array(attempt).max(50),
        attempt: attempt.optional(),
      })
      .strict()
  ),
});
