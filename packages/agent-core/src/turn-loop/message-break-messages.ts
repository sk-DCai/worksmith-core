// The collected half of the message-break protocol (F2): the same split the
// live stream performed (`message-break-stream.ts`), applied to the turn's
// collected `UIMessage`s at the PROJECTION seams — turn finalization here, and
// the desktop settlement writer on its side.
//
// DELIBERATELY NOT APPLIED TO THE CHECKPOINT. The checkpoint's `uiMessages`,
// the resume seed and the model-facing history keep the model's literal text,
// break tokens included: `resumedAssistantMessages` reconciles a resumed step
// by part counts, and a split that multiplied parts under it would make the
// positional walk land on the wrong boundary. Splitting only where messages
// LEAVE the turn loop keeps every internal invariant untouched, and both
// output seams derive the same ids the stream stamped on its `start` chunks —
// segment one keeps the source message's own id, continuations are
// `messageBreakContinuationId(id, 2..)` — so live, ledger, transcript rows and
// settled snapshot agree message for message.

import { messageBreakContinuationId, splitPartsAtMessageBreaks } from '@worksmith/protocol';
import type { UIMessage } from 'ai';

/**
 * The turn's messages with every assistant message split at its break lines.
 * Messages without breaks (and every non-assistant message) come back as the
 * same objects, so an untouched turn projects byte-identically to before.
 *
 * A message with no id cannot mint continuation ids and is left whole — the
 * projection ports already refuse unidentifiable messages, and inventing an
 * id here would only hide that.
 */
export function splitAssistantUiMessages(messages: readonly UIMessage[]): readonly UIMessage[] {
  return messages.flatMap((message) => {
    if (message.role !== 'assistant') return [message];
    const id: unknown = message.id;
    if (typeof id !== 'string' || id.length === 0) return [message];
    const groups = splitPartsAtMessageBreaks(message.parts);
    if (groups === null) return [message];
    return groups.map((parts, index) =>
      index === 0
        ? { ...message, parts: [...parts] }
        : { ...message, id: messageBreakContinuationId(id, index + 1), parts: [...parts] }
    );
  });
}
