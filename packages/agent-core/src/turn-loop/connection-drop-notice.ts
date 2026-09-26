// L1-7c: the quiet line a re-sent step opens with after its stream dropped
// mid-reply.
//
// The transport retry resets the run's stream generation, which discards the
// dropped words from the live view and from the step's UI message. This puts
// one `data-connection-drop` part right after the retried message's `start`, so
// the live view, the settled checkpoint and a reload all show where the words
// were. It rides the UI stream only: no model message ever carries it, so the
// model never sees the interruption, or its own partial words, as a turn.

import { CONNECTION_DROP_PART_TYPE } from '@worksmith/protocol';
import type { UIMessageChunk } from 'ai';

/** `stream` with the connection-drop part inserted once, after its first `start`. */
export function withConnectionDropNotice(
  stream: ReadableStream<UIMessageChunk>
): ReadableStream<UIMessageChunk> {
  let noticed = false;
  return stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        if (noticed || chunk.type !== 'start') return;
        noticed = true;
        controller.enqueue({ type: CONNECTION_DROP_PART_TYPE, data: {} });
      },
    })
  );
}
