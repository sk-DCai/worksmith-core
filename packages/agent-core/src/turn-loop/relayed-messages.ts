import type { ModelMessage } from 'ai';
import { appendCheckpointMessages } from './turn-checkpoint.js';
import type { TurnCheckpoint } from './types.js';

/**
 * L1-4: how a task agent hears from the main chat while it works.
 *
 * `task_message` queues text in the task's durable inbox; the child takes it in
 * at its next step boundary, before the model is called, as ONE durable write
 * of the checkpoint that carries it (the durability port commits that
 * checkpoint and the inbox consumption together). Relayed text is context, not
 * teaching: the child run is event-started, so S-1 never lets it write memory.
 */
export interface RelayedMessageDeliveryPort {
  /**
   * The checkpoint with this run's pending relayed messages appended, durably
   * written, or null when nothing is waiting. Absent in compositions with no
   * inbox (every parent-only and hermetic composition).
   */
  deliverRelayedMessages?(checkpoint: TurnCheckpoint): Promise<TurnCheckpoint | null>;
}

/** Marks relayed text as coming from the main chat, not from the person directly. */
export const RELAYED_MESSAGE_HEADER = 'Message relayed from the main chat while you work:';

/** One relayed message as the child's model sees it. */
export function relayedMessage(text: string): ModelMessage {
  return { role: 'user', content: `${RELAYED_MESSAGE_HEADER}\n${text}` };
}

/** The next checkpoint for a boundary that takes in `texts`, oldest first. */
export function withRelayedMessages(
  checkpoint: TurnCheckpoint,
  texts: readonly string[]
): Promise<TurnCheckpoint> {
  return appendCheckpointMessages(checkpoint, texts.map(relayedMessage));
}
