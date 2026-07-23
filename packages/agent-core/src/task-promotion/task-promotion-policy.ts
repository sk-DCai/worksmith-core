import { z } from 'zod';

const directReasonSchema = z.enum([
  'external_trigger',
  'user_explicit',
  'subtask',
  'approval_gate',
  'artifact_produced',
]);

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
  readonly policyVersion: 'worksmith.signal-driven.v1';
}

export interface TaskPromotionPolicy {
  evaluate(signal: PromotionSignal): TaskPromotionDecision;
}

export const TASK_PROMOTION_POLICY_VERSION = 'worksmith.signal-driven.v1' as const;
