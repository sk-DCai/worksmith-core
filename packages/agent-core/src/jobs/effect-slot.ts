import type { CheckpointKey, JobAttemptId, OperationIntentId } from './job-identity.js';

/**
 * Where one reserved tool call's C1 intent lives (L1-6b, CL-291). This is the
 * ONE slot shape every C1 consumer reads: native file writes now, and
 * code.publish (card L3-5b) later. Keep it small and stable.
 *
 * The runtime allocates it when it reserves the call, from durable facts only:
 * the plan is the model attempt that made the call, the ordinal is the call's
 * place among that attempt's reservations, and the intent id is a pure function
 * of (job, plan, ordinal), never of model text or call ids. A consumer admits
 * and claims its intent BEFORE its write, then completes or fails it; the
 * runtime seals the plan when the step commits, or at the rebuilt checkpoint
 * after a crash. The job is the consumer's own (the task id).
 */
export interface EffectIntentSlot<Request = unknown> {
  /** The call's arguments exactly as the runtime reserved them. */
  readonly request: Request;
  readonly intentId: OperationIntentId;
  /** The checkpoint the plan's step started from. */
  readonly checkpointKey: CheckpointKey;
  readonly planId: string;
  readonly ordinal: number;
  /** The run's current C1 episode. */
  readonly jobAttemptId: JobAttemptId;
  readonly leaseOwner: string;
  readonly leaseExpiresAt: string;
}

/**
 * The one shared port: `slotFor(toolCallId)`. It answers the slot of a call the
 * runtime reserved, or `null` when the call's run has no C1 episode (a
 * follow-up beside a live sibling run, CL-285). Such a run admits no C1 intent,
 * and each consumer decides what that means: native writes stay on the per-run
 * ledger, code.publish refuses. It throws for a call the runtime never reserved.
 */
export type EffectSlotPort = (toolCallId: string) => EffectIntentSlot | null;
