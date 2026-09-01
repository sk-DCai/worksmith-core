// How a resumed approval's collected message becomes the turn's messages again.
//
// The SDK resumes a gated call by CONTINUING the suspended assistant message:
// the dispatch is seeded with it (`ModelStepInput.resumeUiMessage`), the awaited
// output lands on the tool part that is already there, and whatever the model
// says next is APPENDED to the same parts array. One message comes back where
// the turn has, since D-63, two: the message that asked for permission, and the
// message the model wrote once it had it ("message, then tool call, tool call,
// message").
//
// So the split is positional, and it is exact: the SDK only ever updates a part
// in place or appends after it, so parts `[0, seed.parts.length)` are the
// suspended message(s) finishing and everything beyond that is what the resumed
// dispatch produced. That is the same boundary the chunk normalizer flushes the
// post-resume `start` at (`run-lifecycle-normalizer.ts`), which is why the live
// stream and the durable rows cut in the same place.

import type { UIMessage } from 'ai';

/**
 * The turn's assistant messages after a resumed dispatch: the earlier ones
 * untouched, the suspended one(s) updated in place under their own ids, and —
 * when the resume produced anything of its own — one new message for it.
 *
 * `priorMessages` is the checkpoint's whole list, and the return value replaces
 * it, because the number of trailing messages the resumed dispatch continues is
 * not always one: a turn can pass two gates, in which case the seed covers the
 * suspended message AND the message written after the first gate.
 */
export function resumedAssistantMessages(input: {
  readonly priorMessages: readonly UIMessage[];
  readonly seed: UIMessage;
  readonly resumed: UIMessage;
  readonly postResumeMessageId: string;
}): readonly UIMessage[] {
  // Nothing to continue: a suspension always commits the message that asked, so
  // this is a checkpoint no build of ours wrote. The resumed message is then the
  // whole turn and keeps its own identity rather than being relabelled.
  if (input.priorMessages.length === 0) return [input.resumed];
  const continued = continuedMessages(input.priorMessages, input.seed);
  const kept = input.priorMessages.slice(0, input.priorMessages.length - continued.length);
  let offset = 0;
  const rebuilt = continued.map((message) => {
    const parts = input.resumed.parts.slice(offset, offset + message.parts.length);
    offset += message.parts.length;
    return { ...message, parts };
  });
  const tail = input.resumed.parts.slice(offset);
  return tail.length === 0
    ? [...kept, ...rebuilt]
    : [...kept, ...rebuilt, { ...input.resumed, id: input.postResumeMessageId, parts: tail }];
}

/**
 * The trailing messages the resume seed is made of, identified by part count.
 *
 * The seed is the collector's private copy of everything the suspended step had
 * produced, so its parts are exactly the parts of the trailing messages the turn
 * split that step into. Walking backwards until the counts agree finds them
 * without the checkpoint having to record the split.
 *
 * FALLBACK, stated rather than silent: if no run of trailing messages adds up —
 * a checkpoint written by another build, or a seed that is not the collector's
 * own — the last message alone is continued, which is exactly what the turn loop
 * did for every resume before D-63. That keeps a mismatch to one merged bubble
 * instead of a duplicated or dropped reply.
 */
function continuedMessages(
  priorMessages: readonly UIMessage[],
  seed: UIMessage
): readonly UIMessage[] {
  let parts = 0;
  for (let index = priorMessages.length - 1; index >= 0; index -= 1) {
    const message = priorMessages[index];
    if (message === undefined) break;
    parts += message.parts.length;
    if (parts === seed.parts.length) return priorMessages.slice(index);
    if (parts > seed.parts.length) break;
  }
  return priorMessages.slice(-1);
}
