import type { ModelMessage } from 'ai';

/**
 * The messages with every reasoning part taken out of assistant messages; an
 * assistant message that held only reasoning goes. Unchanged messages keep
 * their identity, so the result is byte-identical wherever nothing was removed.
 *
 * Why (HIST-1): Claude Opus 5.5 binds each signed thinking block to the exact
 * history before it. A block may be replayed only under that prefix, or not at
 * all; removing thinking is always allowed. So wherever the history before a
 * block is rewritten (a compaction's new summary, a picture sent once and then
 * dropped), the thinking produced under the old history goes with it.
 */
export function withoutReasoning(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  return messages.flatMap((message): ModelMessage[] => {
    if (message.role !== 'assistant' || typeof message.content === 'string') return [message];
    if (!message.content.some((part) => part.type === 'reasoning')) return [message];
    const content = message.content.filter((part) => part.type !== 'reasoning');
    return content.length === 0 ? [] : [{ ...message, content }];
  });
}
