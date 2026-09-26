import { z } from 'zod';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

/**
 * Agent-to-agent messaging (D-A5/D-A13): ONE persistent thread per agent PAIR,
 * rendered view-only everywhere.
 *
 * The pair — not the conversation — is the identity. Two agents that talk on
 * Monday about a renewal and on Friday about a standup share one thread, which
 * is what makes "open the pair" a stable destination for a provenance pill and
 * what stops the desk from accumulating a thread per exchange. The pair key is
 * the two agent ids sorted and joined, so it is derivable from either direction
 * and a `(a,b)` lookup and a `(b,a)` lookup land on the same row.
 *
 * Nothing here is writable from the UI. The only writer is the `message_agent`
 * tool inside a run, and the reply comes back through a normal gated run for
 * the recipient — so an A2A message is subject to the same admission and
 * approval pipeline as anything else the receiving agent then does.
 */

export const A2A_LIMITS = {
  /** One agent's threads on the Threads chip. */
  threadsPerAgent: 200,
  /** One pair thread's messages on a single read. */
  messagesPerThread: 500,
  /** A single message body. Agents brief each other; they do not paste files. */
  bodyCharacters: 8_000,
  /** Files handed over with one message (L5-5): read grants, not copies. */
  attachmentsPerMessage: 8,
  /** The optional human label the pair thread carries. */
  topicCharacters: 200,
  /**
   * How a sender may NAME a recipient in `message_agent` — a roster name or an
   * agent id, so the bound covers whichever is longer. Deliberately generous
   * and deliberately bounded: an unbounded name is a place to hide a paragraph
   * of instructions aimed at whoever renders the refusal.
   */
  recipientCharacters: 200,
} as const;

/**
 * The bounds on DELIVERY — the half of A2A that spends money and can run away.
 *
 * WHY A BOUND EXISTS AT ALL. A delivery enqueues a real run for the recipient,
 * and that run may itself call `message_agent`. Nothing else in the loop stops
 * A→B→A→B: each hop is an independently reasonable act by an agent that cannot
 * see the chain it is in, every hop costs a full model turn, and no person is
 * watching. This is the only place the cycle is visible, so this is where it is
 * cut.
 *
 * WHY THE COUNT IS OVER MESSAGES AND NOT OVER "HOPS". A hop leaves up to two
 * rows in `agent_thread_messages` — the delivery, and the reply harvested from
 * the recipient's run — and the two are not distinguishable in the durable row
 * (both carry run provenance). Counting rows therefore over-counts a hop by at
 * most one, which is the conservative direction: the bound can only refuse
 * EARLIER than the nominal four round trips, never later. Counting durable rows
 * rather than an in-memory ledger is what makes the bound survive a restart,
 * which matters because queued runs do.
 *
 * WHY PER THREAD AND PER HOUR. Per thread, because a pair that is looping is
 * the unit that is looping — bounding an agent globally would let one runaway
 * pair silence every other conversation that agent is in. Per hour, because a
 * chain that is genuinely useful ("ask Ops, come back to me") completes in
 * seconds, while a loop keeps going; an hour is long enough that the bound
 * never fires on real work and short enough that a wedged pair recovers on its
 * own without anyone clearing state.
 */
export const A2A_DELIVERY_LIMITS = {
  /** Durable rows one pair may accumulate inside {@link A2A_DELIVERY_LIMITS.windowMs}. */
  threadMessagesPerWindow: 8,
  /** The rolling window the count is taken over. One hour. */
  windowMs: 3_600_000,
  /**
   * How much of the pair's history rides into the recipient's run as context.
   * Small on purpose: the thread is a briefing channel, not a transcript to
   * re-read, and every message in the window is paid for on every hop.
   */
  contextMessages: 10,
} as const;

/** The tool an agent calls to ask a colleague and wait for the answer (L8-1). */
export const REQUEST_FROM_AGENT_TOOL_NAME = 'request_from_agent';

/**
 * The bounds on a CHAIN of asks (L8-1). The pair bound above cannot see
 * A→B→C→A; a chain can. Every delivery made from a run that a chain started or
 * resumed carries that chain's id one hop further on, and a person's message
 * starts a new chain.
 */
export const A2A_CHAIN_LIMITS = {
  /** The most asks one chain may make, counting the first. */
  hops: 4,
  /** How long an ask waits for its answer when the agent names no deadline. */
  defaultDeadlineMinutes: 30,
  /** The longest an ask may wait. */
  maxDeadlineMinutes: 120,
} as const;

/**
 * The canonical key for a pair: both ids sorted, joined by a separator that
 * cannot occur inside a runtime id (`runtimeIdSchema` admits only alphanumerics
 * and `._:-`). Deriving it here rather than in each store keeps the two sides
 * of the desk — the tool that writes and the rail that reads — agreeing on one
 * spelling.
 */
export const A2A_PAIR_KEY_SEPARATOR = '|';

export const agentPairKeySchema = z
  .string()
  .min(3)
  .max(260)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:-]*\|[A-Za-z0-9][A-Za-z0-9._:-]*$/u,
    'A pair key is two runtime agent ids joined by a single pipe'
  );
export type AgentPairKey = z.infer<typeof agentPairKeySchema>;

/** Sorts a pair into its canonical key. Callers never spell the key by hand. */
export function agentPairKey(first: string, second: string): string {
  const [low, high] = first <= second ? [first, second] : [second, first];
  return `${low}${A2A_PAIR_KEY_SEPARATOR}${high}`;
}

/**
 * One pair thread as the Threads chip reads it. `messageCount` and
 * `lastMessageAt` are denormalized onto the row so the chip can render a roster
 * of pairs without a per-thread aggregate; both are maintained by the same
 * append that writes the message.
 */
export const agentThreadSchema = z
  .object({
    id: idSchema,
    pairKey: agentPairKeySchema,
    /** The lexicographically lower agent id of the pair. */
    agentAId: idSchema,
    /** The lexicographically higher agent id of the pair. */
    agentBId: idSchema,
    topic: z.string().min(1).max(A2A_LIMITS.topicCharacters).nullable(),
    messageCount: nonnegativeSafeIntegerSchema,
    lastMessageAt: isoTimestampSchema.nullable(),
    createdAt: isoTimestampSchema,
  })
  .strict();
export type AgentThread = z.infer<typeof agentThreadSchema>;

/**
 * One version handed over with a pair-thread message (L5-5). The message
 * carries a READ GRANT on exactly this version for the recipient, never a copy
 * and never access to the sender's folder; `contentHash` pins the bytes, so a
 * later version of the same file is a different hand-over. `name` is the file's
 * name as the sender's path spelled it, for the card, and is not trusted text.
 */
export const threadMessageAttachmentSchema = z
  .object({
    artifactId: idSchema,
    version: z.number().int().positive(),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/u),
    name: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(255).nullable(),
  })
  .strict();
export type ThreadMessageAttachment = z.infer<typeof threadMessageAttachmentSchema>;

/**
 * One message inside a pair thread. `taskId`/`runId` are ADVISORY provenance —
 * they name where the message came from so a transcript pill can deep-link, and
 * they are nullable because a message can outlive the run that sent it. No
 * foreign key crosses into runs/tasks (same stance as memory provenance).
 */
export const agentThreadMessageSchema = z
  .object({
    id: idSchema,
    threadId: idSchema,
    fromAgentId: idSchema,
    toAgentId: idSchema,
    body: z.string().min(1).max(A2A_LIMITS.bodyCharacters),
    taskId: idSchema.nullable(),
    runId: idSchema.nullable(),
    createdAt: isoTimestampSchema,
    /** Versions handed over with the message (L5-5); absent when there are none. */
    attachments: z
      .array(threadMessageAttachmentSchema)
      .min(1)
      .max(A2A_LIMITS.attachmentsPerMessage)
      .optional(),
  })
  .strict();
export type AgentThreadMessage = z.infer<typeof agentThreadMessageSchema>;

/**
 * How a recipient's REPLY stands, when one is still owed.
 *
 * WHY THIS EXISTS AT ALL. A pair thread row carries a count and an instant and
 * nothing else, so every surface that wanted to say "these two are talking right
 * now" could only say "these two spoke recently" — and for the whole of Wave C
 * the desk said the stronger thing with the weaker fact behind it (an animated
 * dot on an exchange that had been finished for four minutes). The fact that
 * makes the stronger claim honest is not on this table: a delivery starts a run
 * for the recipient on the hidden per-(thread, recipient) task, and THAT run is
 * either in flight or it is not. This is that fact, projected — never stored,
 * because a liveness column would be a lie the moment a process died holding it.
 *
 * TWO STATES, BOTH READ OFF THE RUNTIME LEDGER:
 *
 *   running   — the reply run is queued or executing. Someone is composing an
 *               answer as you read this; "now" is a true word.
 *   suspended — the reply run stopped and can still continue: it is waiting on
 *               an approval or a reconciliation. A reply is owed and is not
 *               being written; "awaiting" is the true word.
 *
 * Every other runtime state — completed, failed, cancelled, cancel_requested,
 * outcome_unknown — makes NO claim and produces no row here. A run being torn
 * down or whose outcome nobody knows is not a reply anyone should be told to
 * wait for, and the absence of a row means exactly "nothing is owed", which is
 * what a surface should render when it has nothing.
 */
export const agentThreadReplyStateSchema = z.enum(['running', 'suspended']);
export type AgentThreadReplyState = z.infer<typeof agentThreadReplyStateSchema>;

/**
 * One pair that is waiting on one agent, right now.
 *
 * `agentId` is the agent OWING the reply — the recipient of the newest message
 * in the thread, which is the only side a run can be pending for (a reply is
 * harvested and never enqueues anything back, so the other direction is settled
 * by construction). Naming it lets a surface say WHO rather than "someone".
 */
export const agentThreadPendingReplySchema = z
  .object({
    threadId: idSchema,
    agentId: idSchema,
    state: agentThreadReplyStateSchema,
  })
  .strict();
export type AgentThreadPendingReply = z.infer<typeof agentThreadPendingReplySchema>;
