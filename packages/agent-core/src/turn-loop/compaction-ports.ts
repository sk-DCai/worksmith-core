/**
 * What checkpoint compaction (L2-5) reads and writes outside the turn.
 *
 * Both ports are optional: a composition without them still compacts, from the
 * model's digest alone, and simply keeps no durable record.
 */

/**
 * The task's state as the DATABASE holds it (L1-3's copy, CL-196), never the
 * projected file on disk. Every field is model-authored data: the summary quotes
 * it inside the untrusted framing and never treats it as an instruction.
 */
export interface TaskStateForCompaction {
  readonly version: number;
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly decisions: readonly string[];
  readonly filesProduced: readonly string[];
  readonly openItems: readonly string[];
  readonly nextStep: string | null;
}

export interface CompactionTaskStatePort {
  /** The task's current state, or `null` before its first committed step. */
  current(taskId: string): Promise<TaskStateForCompaction | null>;
}

/**
 * Why a compaction ran:
 * - `boundary`: past the threshold, at a committed step with no tool call in flight;
 * - `forced`: the next request would not fit before a boundary arrived;
 * - `overflow`: the provider refused the request as over its window.
 */
export type CompactionTrigger = 'boundary' | 'forced' | 'overflow';

/** One compaction, as the durable log records it. */
export interface CompactionRecord {
  readonly runId: string;
  readonly agentId: string;
  readonly taskId?: string;
  readonly stepIndex: number;
  readonly trigger: CompactionTrigger;
  /** Estimated tokens of the step surface before and after. */
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly summaryVersion?: number;
  /** The auxiliary summarization attempt, already reserved and settled on its own. */
  readonly auxiliaryAttemptId?: string;
  /** What that call reported; absent when nothing was reported, never zero. */
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
}

export interface CompactionLogPort {
  record(entry: CompactionRecord): Promise<void>;
}
