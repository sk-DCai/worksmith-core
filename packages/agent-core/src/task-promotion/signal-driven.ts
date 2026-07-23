import {
  type PromotionSignal,
  promotionSignalSchema,
  TASK_PROMOTION_POLICY_VERSION,
  type TaskPromotionPolicy,
} from './task-promotion-policy.js';

export function promotionSignalQualifies(input: PromotionSignal): boolean {
  const signal = promotionSignalSchema.parse(input);
  return (
    signal.reason !== 'tool_finished' ||
    signal.toolClass === 'workspace' ||
    signal.toolClass === 'external'
  );
}

export function createSignalDrivenPromotionPolicy(): TaskPromotionPolicy {
  return Object.freeze({
    evaluate(input: PromotionSignal) {
      const signal = promotionSignalSchema.parse(input);
      return {
        kind: promotionSignalQualifies(signal) ? 'promote' : 'defer',
        reason: signal.reason,
        policyVersion: TASK_PROMOTION_POLICY_VERSION,
      } as const;
    },
  });
}
