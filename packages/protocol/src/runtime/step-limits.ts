/**
 * STEP-CAP-1 (Saad, CL-1460): the steps a run may take before it pauses for
 * the person's Continue, which grants another allowance of the same size. It
 * is every ordinary run's default and a task agent's reserved allowance.
 */
export const RUN_STEP_LIMIT = 150;

/**
 * Every allowance a stored task agent may carry: today's; 120 for one reserved
 * before STEP-CAP-1; and 32 for one reserved before task agents. A stored child
 * keeps the allowance it was admitted with, because its frozen checkpoint
 * hashes it, so readers accept all three and new reservations write today's.
 */
export const DELEGATION_STEP_LIMITS = [32, 120, RUN_STEP_LIMIT] as const;
export type DelegationStepLimit = (typeof DELEGATION_STEP_LIMITS)[number];

export function isDelegationStepLimit(value: unknown): value is DelegationStepLimit {
  return DELEGATION_STEP_LIMITS.some((limit) => limit === value);
}
