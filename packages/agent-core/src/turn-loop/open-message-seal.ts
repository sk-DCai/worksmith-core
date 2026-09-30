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
 * commits a terminal ERROR this closes a message the completed attempt left
 * open, with the same `finish(error)` the runner writes for its own failures.
 * Nothing else is sealed: a continuing step, a suspension and a yield keep
 * today's behaviour, and a message already closed (by the runner's seal or the
 * provider's own `finish`) is left alone.
 */

import type { UIMessageChunk } from 'ai';
import type { ModelAttempt, TurnCheckpoint, TurnDurabilityPort } from './types.js';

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
   * Before `commitModelAttempt`: when the checkpoint ends the turn with an
   * error and the completed attempt's last durable chunk left the message
   * open, write `finish(error)` so the store accepts the terminal. A refused
   * write throws, and the commit's own catch reports it.
   */
  closeOnTerminalError(
    attempt: Pick<ModelAttempt, 'attemptId'>,
    checkpoint: Pick<TurnCheckpoint, 'terminalError'>
  ): Promise<void>;
}

/** One per turn: only the latest write matters, and it names its own attempt. */
export function createOpenMessageSeal(
  durability: Pick<TurnDurabilityPort, 'writeChunk'>
): OpenMessageSeal {
  let last: ChunkWrite | undefined;
  const write = async (chunk: ChunkWrite): Promise<void> => {
    last = chunk;
    await durability.writeChunk?.(chunk);
  };
  return {
    write,
    async closeOnTerminalError(attempt, checkpoint) {
      // An attempt that wrote nothing (a fake runner, or no durable stream)
      // opened no message, and the store has no lifecycle to refuse with.
      if (checkpoint.terminalError === undefined || last?.attemptId !== attempt.attemptId) return;
      if (TERMINAL_CHUNK_TYPES.has(last.chunk.type)) return;
      await write({ ...last, chunk: { type: 'finish', finishReason: 'error' } });
    },
  };
}
