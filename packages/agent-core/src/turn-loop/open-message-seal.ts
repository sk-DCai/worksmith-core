/**
 * RUN-END-1 (CL-1132, D1): the run's message seal follows the loop's final
 * decision.
 *
 * The store refuses a terminal checkpoint while the run's message is still
 * open (`run-stream-state.ts`). The step runner seals the message itself only
 * for the endings it can see (a tool failure, the failure budget, the step
 * limit, a yield). It cannot see the loop's guards or its progress judge, so a
 * turn they stopped reached the commit with the message open, the store refused
 * it, and the run ended "could not be confirmed" instead of with the guard's
 * own failure.
 *
 * So the loop's durable chunk writes go through here, and before the loop
 * commits a step that ends the turn with an ERROR this closes a message the
 * completed attempt left open, with the same `finish(error)` the runner writes
 * for its own failures. That includes a step whose next step could not be
 * prepared (RUN-END-2), which commits without a terminal but still ends the
 * turn. Nothing else is sealed: a continuing step, a suspension and a yield
 * keep today's behaviour, and a message already closed (by the runner's seal or
 * the provider's own `finish`) is left alone.
 */

import type { UIMessageChunk } from 'ai';
import { err, ok, type Result } from '../shared/result.js';
import { safeLogContext, safeTurnError } from './safe-errors.js';
import type { Logger, ModelAttempt, RunAgentTurnError, TurnDurabilityPort } from './types.js';

/** One durable chunk write, exactly as the loop hands it to `writeChunk`. */
type ChunkWrite = Parameters<NonNullable<TurnDurabilityPort['writeChunk']>>[0];

/** Chunks after which the durable message lifecycle is terminal (`ui-message-lifecycle.ts`). */
const TERMINAL_CHUNK_TYPES: ReadonlySet<UIMessageChunk['type']> = new Set([
  'finish',
  'error',
  'abort',
]);

export interface OpenMessageSeal {
  /** Write one chunk to the durable stream, remembering it as the latest. */
  write(chunk: ChunkWrite): Promise<void>;
  /**
   * Before `commitModelAttempt`: when the step ends the turn with `error` and
   * the completed attempt's last durable chunk left the message open, write
   * `finish(error)` so the store accepts the terminal. A refused write is
   * logged as the seal's own refusal and ends the turn uncertain.
   */
  closeOnError(
    attempt: Pick<ModelAttempt, 'attemptId'>,
    error: RunAgentTurnError | undefined
  ): Promise<Result<void, RunAgentTurnError>>;
}

/** One per turn: only the latest write matters, and it names its own attempt. */
export function createOpenMessageSeal(
  durability: Pick<TurnDurabilityPort, 'writeChunk'>,
  logger: Pick<Logger, 'error'>
): OpenMessageSeal {
  let last: ChunkWrite | undefined;
  const write = async (chunk: ChunkWrite): Promise<void> => {
    last = chunk;
    await durability.writeChunk?.(chunk);
  };
  return {
    write,
    async closeOnError(attempt, error) {
      // An attempt that wrote nothing (a fake runner, or no durable stream)
      // opened no message, and the store has no lifecycle to refuse with.
      if (error === undefined || last?.attemptId !== attempt.attemptId) return ok(undefined);
      if (TERMINAL_CHUNK_TYPES.has(last.chunk.type)) return ok(undefined);
      try {
        await write({ ...last, chunk: { type: 'finish', finishReason: 'error' } });
        return ok(undefined);
      } catch {
        // The step ran and may have billed, but its message could not be closed,
        // so its outcome cannot be made durable: outcome-unknown, as for a
        // refused commit, named as the seal's refusal.
        logger.error('message seal was refused', {
          runId: last.runId,
          ...safeLogContext('message_seal_refused'),
        });
        return err(safeTurnError('model_outcome_unknown'));
      }
    },
  };
}
