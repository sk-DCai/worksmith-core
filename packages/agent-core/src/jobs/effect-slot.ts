import type { CheckpointKey, JobAttemptId, JobId, OperationIntentId } from './job-identity.js';

/**
 * Where one reserved tool call's C1 intent lives (L1-6b).
 *
 * The runtime allocates it when it reserves the call, from durable facts only:
 * the plan is the model attempt that made the call, the ordinal is the call's
 * place among that attempt's reservations, and the intent id is a pure function
 * of (job, plan, ordinal), never of model text or call ids. A consumer that
 * performs an external write admits and claims its intent here BEFORE the
 * write, then completes or fails it; the runtime seals the plan when the step
 * commits, or at the rebuilt checkpoint after a crash.
 */
export interface EffectIntentSlot {
  readonly jobId: JobId;
  /** The call's arguments as the runtime reserved them. */
  readonly request: unknown;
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
 * The one shared port: the slot of a call the runtime reserved, or `null` when
 * the call's run has no C1 episode (a follow-up beside a live sibling run,
 * CL-285). Such a run admits no C1 intent; each consumer decides what that
 * means for it (native writes stay on the per-run ledger; code.publish refuses).
 * Throws for a call this runtime never reserved.
 */
export type EffectSlotPort = (toolCallId: string) => EffectIntentSlot | null;
