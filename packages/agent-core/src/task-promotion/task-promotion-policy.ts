import { taskPromotionReasonSchema } from '@worksmith/protocol';
import { z } from 'zod';

/**
 * Reasons that carry no tool detail. `user_explicit` is here and NOT material:
 * a person asking for something is the start of a run, never evidence that work
 * was done (CONTRACTS §4). `external_trigger` is the same shape — a webhook
 * firing is an event, not an outcome.
 */
const directReasonSchema = taskPromotionReasonSchema.exclude(['tool_finished']);

export const promotionSignalSchema = z.discriminatedUnion('reason', [
  z.object({ reason: directReasonSchema }).strict(),
  z
    .object({
      reason: z.literal('tool_finished'),
      toolClass: z.enum(['workspace', 'external', 'local_compute']),
      accessMode: z.enum(['read', 'write']),
      toolName: z.string().min(1).max(256).optional(),
    })
    .strict(),
]);
export type PromotionSignal = z.infer<typeof promotionSignalSchema>;
export type PromotionReason = PromotionSignal['reason'];

export interface TaskPromotionDecision {
  readonly kind: 'promote' | 'defer';
  readonly reason: PromotionReason;
  readonly policyVersion: 'worksmith.signal-driven.v2';
}

export interface TaskPromotionPolicy {
  evaluate(signal: PromotionSignal): TaskPromotionDecision;
}

/**
 * v2 (L5a). v1 promoted on `user_explicit`, so every run — a one-line chat
 * answer included — minted a task at admission and `reserved` was unreachable.
 * The version is stamped on every candidate row, so a row written by either
 * policy stays readable and says which rule produced it.
 */
export const TASK_PROMOTION_POLICY_VERSION = 'worksmith.signal-driven.v2' as const;
