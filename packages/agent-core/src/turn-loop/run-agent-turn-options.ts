import { RUN_STEP_LIMIT } from '@worksmith/protocol';
import type { CapabilityEpochTracker } from './capability-epoch.js';
import type { CompactionTaskScheduler } from './compaction-task.js';
import type { ProgressJudge } from './progress-judge.js';
import type { TurnCompactionOptions } from './turn-compaction.js';

// The options contract for `runAgentTurn` and the defaults each option falls
// back to — extracted so the loop file holds only the loop.

/**
 * Step ceiling for one turn. A step is one provider generation plus that
 * generation's tool batch, so this bounds how many times a run may loop through
 * the model — the runaway-cost guard. Raised from 50 for genuinely long agentic
 * work. Since RT-3 hitting it PAUSES a job rather than failing it: the last
 * step commits, the run parks resumable (`step_limit_reached`), and the
 * person's Continue grants another allowance (`stepAllowanceGrants`). A run
 * with no job to park still fails, so a ceiling low enough to be reached by
 * real multi-file work is a bug, not a safety net. Cost is bounded by three other
 * controls that fire long before this one — per-step `maxOutputTokens`, the
 * inactivity watchdog, and user cancellation — and typical turns settle in well
 * under twenty steps, so raising the ceiling changes worst-case spend only for
 * runs that are already pathological. 150 since STEP-CAP-1 (Saad, CL-1460).
 */
export const DEFAULT_MAX_STEPS = RUN_STEP_LIMIT;
/**
 * Dispatch attempts per step. One retry only, and only for failures classified
 * safe to retry (`isSafeToRetry`): a retry replays the ENTIRE step against the
 * provider and is billed again, and a mid-stream failure discards the partial
 * generation. Watchdog stalls and outcome-unknown failures are deliberately not
 * retried at all. Two is the right number for a long run: it absorbs a single
 * transient connect failure without turning a flapping provider into an
 * unbounded, billed retry loop.
 */
export const DEFAULT_MAX_MODEL_ATTEMPTS = 2;
export const DEFAULT_DIGEST_LIMIT = 5;
/**
 * How many times ONE turn may recover from a provider-confirmed context
 * overflow. Each attempt is authorized only by a moved `replaceGeneration`
 * (plan §3.2-6b), so this is a belt on a brace: the shrink signal already makes
 * a non-shrinking compaction unable to retry at all, and this bounds the case
 * where every pass DOES shrink and the request still will not fit.
 */
export const DEFAULT_MAX_OVERFLOW_RETRIES = 2;

export interface RunAgentTurnOptions {
  readonly maxOutputTokens?: number;
  readonly maxSteps?: number;
  /**
   * RT-3: how many further step allowances this run was granted, one per
   * Continue. The limit is the checkpoint's `maxSteps` times one plus this, so
   * the frozen checkpoint (whose hash includes `maxSteps`) never changes.
   */
  readonly stepAllowanceGrants?: number;
  readonly maxModelAttempts?: number;
  readonly digestLimit?: number;
  readonly now?: () => number;
  readonly onToolStepFinish?: (toolNames: readonly string[]) => Promise<void>;
  readonly maxOverflowRetries?: number;
  /**
   * L1-7b: how long a step keeps re-sending an own-key or local dispatch whose
   * transport failed before any model output (`transport-retry.ts`). Defaults
   * to the attended budget; the runtime passes the run's lane budget.
   */
  readonly transportRetryBudgetMs?: number;
  /** Test seam. Production shares the module tracker so rebuilds are countable across turns. */
  readonly capabilityEpochTracker?: CapabilityEpochTracker;
  /** Named for the compaction summary's `(source, model)` key (RFC C-37). */
  readonly inferenceSourceId?: string;
  /**
   * The compaction budgets.
   *
   * Now RESOLVED from the curated catalog per routed model
   * (`compaction-budget.ts`) rather than left at a flat constant, so this option
   * has become an override rather than the only source: a caller that knows
   * better than the catalog — a base-URL endpoint whose real window it has
   * measured — still wins outright.
   */
  readonly compaction?: TurnCompactionOptions;
  /**
   * Test seam. Production shares the module scheduler so a compaction is
   * single-flighted across the steps of one turn and across turns of one
   * thread; a suite supplies its own so keys cannot leak between cases.
   */
  readonly compactionScheduler?: CompactionTaskScheduler;
  /**
   * JEV-DECIDE-1: asked "is this run still making progress?" at a repeated
   * identical call and at the step limit. Only a confident `'stuck'` ends the
   * turn (`no_progress_judged`); absent, unsure or failing, today's rules apply.
   */
  readonly progressJudge?: ProgressJudge;
}
