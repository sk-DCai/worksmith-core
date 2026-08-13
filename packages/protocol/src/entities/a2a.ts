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
  /** The optional human label the pair thread carries. */
  topicCharacters: 200,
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
  })
  .strict();
export type AgentThreadMessage = z.infer<typeof agentThreadMessageSchema>;
