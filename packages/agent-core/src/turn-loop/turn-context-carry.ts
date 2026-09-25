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
 * every assembly: when the input carried a block and the output carries none,
 * the input's newest block is re-attached byte for byte, never re-rendered, so
 * a compaction cannot change memory, the clock or a skill mid-turn. It goes on
 * the summary framing when there is one, otherwise on the first user message,
 * otherwise on a message of its own at the front.
 *
 * The checkpoint stores the assembled surface, so a carried block is also what
 * a resumed run replays. The next turn starts from history plus its own newest
 * user message, which carries that turn's block; nothing is carried then.
 *
 * Exactly one block, always: should a surface ever arrive with more than one
 * (an old framing replayed beside a new turn's message), every block but the
 * newest is stripped first.
 */
export function carryTurnContext(
  input: readonly ModelMessage[],
  assembled: readonly ModelMessage[]
): readonly ModelMessage[] {
  const output = onlyNewestBlock(assembled);
  if (output.some(carriesBlock)) return output;
  const block = newestBlock(input);
  if (block === null) return output;
  const framing = output.findIndex(
    (message) =>
      message.role === 'user' &&
      typeof message.content === 'string' &&
      message.content.startsWith(SUMMARY_OPEN)
  );
  const target = framing >= 0 ? framing : output.findIndex((message) => message.role === 'user');
  if (target < 0) return [{ role: 'user', content: block }, ...output];
  return output.map((message, index) =>
    index === target && message.role === 'user'
      ? { ...message, content: withVolatileSuffix(message.content as UserContent, block) }
      : message
  );
}

/**
 * Every appended turn-context block removed, for replaying a finished run as
 * history (L2-4). A block belongs to the turn it was rendered for: history is
 * replayed without it, exactly as the transcript holds that turn, so a later
 * turn never reads an old clock or an old recall as current. A message that was
 * only a block goes.
 */
export function withoutTurnContext(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  return messages.flatMap((message): ModelMessage[] => {
    if (!carriesBlock(message) || message.role !== 'user') return [message];
    const content = withoutBlock(message.content);
    return content === null ? [] : [{ ...message, content }];
  });
}

/** Remove every appended block except the newest; a message that was only a block goes. */
function onlyNewestBlock(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  const carriers = messages.flatMap((message, index) => (carriesBlock(message) ? [index] : []));
  if (carriers.length <= 1) return messages;
  const keep = carriers.at(-1);
  return messages.flatMap((message, index): ModelMessage[] => {
    if (index === keep || !carriers.includes(index) || message.role !== 'user') return [message];
    const content = withoutBlock(message.content);
    return content === null ? [] : [{ ...message, content }];
  });
}

/** The message's content without its appended block, or `null` when nothing else is left. */
function withoutBlock(content: UserContent): UserContent | null {
  if (typeof content === 'string') {
    const block = volatileSuffixOf(content) ?? '';
    const rest = content.slice(0, content.length - block.length);
    return rest.length > 0 ? rest : null;
  }
  const rest = content.slice(0, -1);
  return rest.length > 0 ? rest : null;
}

function carriesBlock(message: ModelMessage): boolean {
  return message.role === 'user' && volatileSuffixOf(message.content) !== null;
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
