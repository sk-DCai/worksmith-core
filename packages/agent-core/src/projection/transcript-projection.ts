import type { TranscriptInteractivePart } from '@worksmith/protocol';
import type { Result } from '../shared/result.js';

/**
 * Seam 3 of the W1a dual write (transcript RFC C-33): the runtime's OWN record
 * of what it said, written by the turn loop whether or not a view existed.
 *
 * WHY A PORT AND NOT A STORE CALL. `@worksmith/agent-core` may not import
 * `@worksmith/db` (ARCHITECTURE.md §5), and this seam has to run inside the turn
 * loop — so the derivation, the store and the clock are all supplied by the
 * desktop composition and this file names only what the runtime KNOWS.
 *
 * WHY THE RUNTIME'S `conversationId` IS NOT ON THIS INPUT. It is minted per TASK
 * (`stableId('conversation', request.taskId)`, `production-admission.ts:411`),
 * and C-4 forbids the transcript from adopting it — copying it would give every
 * chat its own "forever transcript", the thing W1 exists to end. The adapter
 * derives the conversation from the agent, the room or the pair instead (C-3),
 * which is why `agentId` and `taskId` travel and the runtime id does not. Leaving
 * it off the type is the cheapest possible enforcement of that rule.
 *
 * SUBAGENTS NEVER REACH THE REAL ADAPTER. `childSafePorts` swaps in an isolated
 * projection for the same reason it isolates the timeline: a child's messages are
 * not lines in the parent agent's forever transcript, and the child's run id
 * names no product run.
 */

export interface TranscriptProjectionError {
  readonly kind: 'validation' | 'conflict' | 'unavailable';
  readonly message: string;
}

export interface TranscriptAssistantMessage {
  /** Whose transcript this belongs to (C-8's `author_id` for an agent message). */
  readonly agentId: string;
  /** Present for every product run; absent only for runs with no durable task. */
  readonly taskId?: string;
  /** The runtime run — half of C-15's assistant key, `run:<runId>:msg:<id>`. */
  readonly agentRunId: string;
  /** The UI message id — the other half, and what makes seams 2 and 3 dedupe. */
  readonly messageId: string;
  /** Position within this run's finalized assistant messages, for diagnostics. */
  readonly seq: number;
  /** The visible words. The adapter composes the C-11 envelope around them. */
  readonly text: string;
  /** Validated, non-sensitive W3 cards carried beside the visible words. */
  readonly parts?: readonly TranscriptInteractivePart[];
  /**
   * The capability epoch this turn ran under (RFC C-38), stamped by the adapter
   * as `body_json.provenance = {epoch, epochAlgo}`.
   *
   * Optional because a composition without the epoch must keep writing
   * messages: a row is always better than no row.
   *
   * WHAT THE STAMP IS ACTUALLY READ FOR, stated precisely because the earlier
   * wording here claimed more than ships. Compaction does NOT inspect the epoch
   * of the rows it summarizes FROM — `turn-compaction.ts` matches the epoch on
   * the STORED SUMMARY (`readCachedSummary`), so a summary written under a
   * different capability surface is discarded and recomputed. An unstamped
   * message therefore costs nothing at compaction time; the stamp is the
   * transcript's own record of which surface produced the words, and the cache
   * key that keeps a stale summary from being replayed.
   */
  readonly provenance?: { readonly epoch: string; readonly epochAlgo: number };
}

export interface TranscriptProjectionPort {
  /**
   * Record one assistant message in the durable transcript.
   *
   * MUST be idempotent: a resumed run finalizes again, and a settled run is also
   * recorded by seam 2. Both carry the SAME `append_key`, so the second write is
   * a no-op by C-15 rather than a second message.
   *
   * Failure is the caller's to absorb, never the run's: this returns a typed
   * error rather than throwing.
   */
  writeAssistantMessage(
    input: TranscriptAssistantMessage
  ): Promise<Result<void, TranscriptProjectionError>>;
}
