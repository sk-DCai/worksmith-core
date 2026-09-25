import type { ModelMessage } from 'ai';
import { VOLATILE_CONTEXT_TAG } from '../prompts/volatile-context.js';
import { escapeDelimiterTags } from '../shared/untrusted-text.js';
import { approvalResumeUiMessage } from './turn-approval-resume.js';
import { appendCheckpointMessages } from './turn-checkpoint.js';
import type { TurnCheckpoint, TurnDurabilityPort } from './types.js';

/**
 * L1-4: how a task agent hears from the main chat while it works.
 *
 * `task_message` queues text in the task's durable inbox; the child takes it in
 * at its next step boundary, before the model is called, as ONE durable write
 * of the checkpoint that carries it (the durability port commits that
 * checkpoint and the inbox consumption together). Relayed text is context, not
 * teaching: the child run is event-started, so S-1 never lets it write memory.
 */
/**
 * The durability port's optional hook: the checkpoint with this run's pending
 * relayed messages appended, durably written, or null when nothing is waiting.
 * Absent in compositions with no inbox (every parent-only and hermetic one).
 */
export type RelayedMessageDeliveryPort = Pick<TurnDurabilityPort, 'deliverRelayedMessages'>;

/** Marks relayed text as coming from the main chat, not from the person directly. */
export const RELAYED_MESSAGE_HEADER = 'Message relayed from the main chat while you work:';

/**
 * One relayed message as the child's model sees it. The text is the main
 * agent's, which may be quoting a peer or a page, so a turn-context tag inside
 * it is escaped: it cannot close the child's Worksmith block or forge one.
 */
export function relayedMessage(text: string): ModelMessage {
  const safe = escapeDelimiterTags(text, [VOLATILE_CONTEXT_TAG]);
  return { role: 'user', content: `${RELAYED_MESSAGE_HEADER}\n${safe}` };
}

/** True for a message the main chat relayed (built by {@link relayedMessage}). */
export function isRelayedMessage(message: ModelMessage): boolean {
  return (
    message.role === 'user' &&
    typeof message.content === 'string' &&
    message.content.startsWith(`${RELAYED_MESSAGE_HEADER}\n`)
  );
}

/** The next checkpoint for a boundary that takes in `texts`, oldest first. */
export function withRelayedMessages(
  checkpoint: TurnCheckpoint,
  texts: readonly string[]
): Promise<TurnCheckpoint> {
  return appendCheckpointMessages(checkpoint, texts.map(relayedMessage));
}

/**
 * The top of each step: messages relayed from the main chat enter here, before
 * the model is called, as one durable checkpoint; never during an approval replay.
 */
export async function takeRelayedMessages(
  durability: RelayedMessageDeliveryPort,
  checkpoint: TurnCheckpoint
): Promise<TurnCheckpoint> {
  if (approvalResumeUiMessage(checkpoint) || !durability.deliverRelayedMessages) return checkpoint;
  return (await durability.deliverRelayedMessages(checkpoint)) ?? checkpoint;
}
