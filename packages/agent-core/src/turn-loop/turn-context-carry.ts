import type { ModelMessage, UserContent } from 'ai';

import { volatileSuffixOf, withVolatileSuffix } from '../prompts/volatile-context.js';
import { SUMMARY_OPEN } from './compaction-survival.js';

/**
 * Keep this turn's context block on the surface when compaction cuts the message
 * that carried it (L2-3).
 *
 * The volatile block (recalled memory, the clock, the teach note, granted
 * folders, a mentioned skill's body) is appended once to the turn's newest user
 * message. A compaction MID-RUN can put that message in the compressed region,
 * and from then until the run ends the model would work without it. So after
 * every assembly: when the output no longer carries the input's newest block,
 * that block is re-attached byte for byte, never re-rendered, so a compaction
 * cannot change memory, the clock or a skill mid-turn. It goes on the summary
 * framing when there is one, otherwise on the first user message, otherwise on
 * a message of its own at the front.
 *
 * The checkpoint stores the assembled surface, so a carried block is also what
 * a resumed run replays. The next turn starts from history plus its own newest
 * user message, which carries that turn's block; nothing is carried then.
 *
 * Older turns keep their blocks where they were sent (HIST-1): history is
 * append-only, so every turn re-reads the one before it from cache, and a
 * thinking block is never replayed under a history it did not see. The system
 * rules tell the model that only the newest block describes the current turn.
 */
export function carryTurnContext(
  input: readonly ModelMessage[],
  assembled: readonly ModelMessage[]
): readonly ModelMessage[] {
  const block = newestBlock(input);
  if (block === null || newestBlock(assembled) === block) return assembled;
  const framing = assembled.findIndex(
    (message) =>
      message.role === 'user' &&
      typeof message.content === 'string' &&
      message.content.startsWith(SUMMARY_OPEN)
  );
  const target = framing >= 0 ? framing : assembled.findIndex((message) => message.role === 'user');
  if (target < 0) return [{ role: 'user', content: block }, ...assembled];
  return assembled.map((message, index) =>
    index === target && message.role === 'user'
      ? { ...message, content: withVolatileSuffix(message.content as UserContent, block) }
      : message
  );
}

function newestBlock(messages: readonly ModelMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    const block = volatileSuffixOf(message.content);
    if (block !== null) return block;
  }
  return null;
}
