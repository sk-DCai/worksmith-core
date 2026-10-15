import { z } from 'zod';

export const retryRefusalReasonSchema = z.enum([
  'not_failed',
  'superseded',
  'completed_external_action',
  'unresolved_effect',
  'agent_paused',
  'agent_archived',
]);
export type RetryRefusalReason = z.infer<typeof retryRefusalReasonSchema>;
export const runRetrySchema = z
  .object({
    allowed: z.boolean(),
    reason: retryRefusalReasonSchema.optional(),
  })
  .strict();
export type RunRetry = z.infer<typeof runRetrySchema>;
