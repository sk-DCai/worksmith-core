import type { Result } from '../shared/result.js';
import type { TranscriptProjectionError } from './transcript-projection.js';

/**
 * Compaction's durable side (transcript RFC C-37): summaries are a table of
 * their own, NEVER transcript rows.
 *
 * WHY A PORT. `@worksmith/agent-core` may not import `@worksmith/db`
 * (ARCHITECTURE.md §5) and compaction runs inside the turn loop, so the store,
 * the conversation derivation, the ordinal range and the clock are all supplied
 * by the desktop composition. This file names only what the RUNTIME knows.
 *
 * WHY THE RUNTIME'S `conversationId` IS NOT ON THESE INPUTS — the same reason it
 * is absent from {@link TranscriptProjectionPort}: it is minted per TASK, and
 * C-4 forbids the transcript from adopting it. The adapter derives the
 * conversation from the agent (or the room, or the pair), which is why `agentId`
 * and `taskId` travel and the runtime id does not.
 *
 * WHY THE ORDINAL RANGE IS THE ADAPTER'S. C-37 keys a summary by
 * `covers_from_ordinal` and the transcript owes it "a stable, never-renumbered,
 * ordinal-addressed range" (C-5, C-7). Ordinals are a property of the durable
 * transcript; the turn loop holds a MODEL SURFACE, which is a different thing
 * with a different shape and no ordinals at all. So the runtime says WHAT the
 * summary is and the adapter says WHICH ordinals it stands in for — the only
 * split under which the stored range is authoritative rather than guessed.
 */

/** Which cached summary is being asked for — `(source, model)`-keyed per §7 W1b. */
export interface TranscriptSummaryKey {
  /** Whose transcript this is (C-8's `author_id` for an agent message). */
  readonly agentId: string;
  /** Present for every product run; absent only for runs with no durable task. */
  readonly taskId?: string;
  /**
   * The inference SOURCE that produced (or would produce) the summary — W4's
   * workspace-level source row. Keyed per `(source, model)` so a FALLBACK
   * model's summary can never be served in place of the summary the model that
   * normally answers would have written.
   */
  readonly source: string;
  readonly model: string;
}

/** A stored summary, as the turn loop reads it back. */
export interface TranscriptSummaryRecord {
  readonly text: string;
  readonly coversFromOrdinal: number;
  readonly coversToOrdinal: number;
  /** How the summary was PRODUCED. A different vintage is refused, not merged. */
  readonly algorithmVersion: number;
  /** C-38's stamp, as written. Null when the row predates the epoch. */
  readonly epoch: string | null;
  readonly epochAlgo: number | null;
  readonly createdAt: string;
  /**
   * How many messages have landed in this conversation SINCE
   * `coversToOrdinal` — the one number that decides whether a cached summary is
   * still complete.
   *
   * A head-anchored summary stands in for everything it covers, and the model
   * surface carries the rest verbatim. Serving it is therefore correct exactly
   * while the uncovered remainder is still IN that surface; once more has
   * accumulated than the retained tail holds, the cached text silently drops
   * real history, so the caller resummarizes instead. Counted by the adapter
   * because ordinals are the store's, not the runtime's.
   */
  readonly messagesAfterCoverage: number;
}

export interface WriteTranscriptSummaryInput extends TranscriptSummaryKey {
  readonly text: string;
  readonly algorithmVersion: number;
  /** C-38: stamped with the epoch the summarized turn ran under. */
  readonly epoch: string;
  readonly epochAlgo: number;
  /**
   * How many of the conversation's newest messages stay VERBATIM in the model
   * surface, so the adapter can close the covered range short of them. A hint
   * about the surface, not an ordinal — see the header.
   */
  readonly retainedMessageCount: number;
}

export interface TranscriptSummaryPort {
  /**
   * The newest summary for this `(conversation, source, model)`, or `null`.
   *
   * Returns a typed error rather than throwing: a compaction that cannot read
   * its cache must fall back to summarizing again, never fail the turn.
   */
  read(
    key: TranscriptSummaryKey
  ): Promise<Result<TranscriptSummaryRecord | null, TranscriptProjectionError>>;

  /**
   * Record one summary. MUST be idempotent on the C-37 primary key
   * `(conversation_id, source, model, covers_from_ordinal)`: a resumed run that
   * compacts the same span again replaces its own row rather than minting a
   * second vintage of the same range.
   */
  write(
    input: WriteTranscriptSummaryInput
  ): Promise<Result<{ readonly stored: boolean }, TranscriptProjectionError>>;
}
