import {
  type PromotionSignal,
  promotionSignalSchema,
  TASK_PROMOTION_POLICY_VERSION,
  type TaskPromotionPolicy,
} from './task-promotion-policy.js';

/**
 * MATERIAL WORK, and nothing else (CONTRACTS §4).
 *
 * A task is minted only when a run wrote files, took an external action, or
 * produced an artifact. Which makes the two starting signals — `user_explicit`
 * and `external_trigger` — NOT qualify: they say a run began, and a run that
 * began is a run, not a task. Everything they used to promote is still fully
 * recorded; it is recorded as a run and a log, which is what it is.
 *
 * The tool signal splits on where the effect landed rather than on how loud the
 * tool was:
 *  - `workspace` counts only for a WRITE — reading ten files to answer a
 *    question is research, and a research answer is a reply (L6 C3);
 *  - `external` counts either way, because reaching outside this machine is
 *    itself the action (a mailbox read is a call on someone else's system);
 *  - `local_compute` never counts — it is the model thinking with a calculator.
 */
export function promotionSignalQualifies(input: PromotionSignal): boolean {
  const signal = promotionSignalSchema.parse(input);
  if (signal.reason === 'tool_finished') {
    return (
      signal.toolClass === 'external' ||
      (signal.toolClass === 'workspace' && signal.accessMode === 'write')
    );
  }
  return signal.reason !== 'user_explicit' && signal.reason !== 'external_trigger';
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
