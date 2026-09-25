import { z } from 'zod';
import {
  A2A_LIMITS,
  agentThreadMessageSchema,
  agentThreadPendingReplySchema,
  agentThreadSchema,
} from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { handedOverContentSchema } from './artifact-content.js';
import { defineChannel } from './channel.js';
import { requestCap } from './channel-schemas.js';

/**
 * Agent-to-agent pair threads (D-A5/D-A13). READ-ONLY by construction: there
 * is no channel here that writes a message, because the only writer is the
 * `message_agent` tool inside a gated run. A UI that could post into a pair
 * thread would be a second, ungated path into another agent's inbox.
 */
const a2aChannelDefinitions = {
  listThreads: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema.nullable() }).strict(),
      'A2A-thread-list request'
    ),
    response: publicResponseSchema(
      z
        .object({
          threads: z.array(agentThreadSchema).max(A2A_LIMITS.threadsPerAgent),
          /*
           * The pairs on this page that are waiting on a reply RIGHT NOW, at
           * most one row per pair. Carried beside the threads rather than on
           * them because it is not a property of the durable row — it is the
           * state of a run on a hidden task, re-derived on every read (see
           * `agentThreadPendingReplySchema`).
           *
           * Defaulted to empty so a producer that has not been taught to
           * project it degrades to "nothing is owed" — the reading that claims
           * the least — instead of failing the whole page at the boundary.
           */
          pending: z
            .array(agentThreadPendingReplySchema)
            .max(A2A_LIMITS.threadsPerAgent)
            .default([]),
        })
        .strict()
    ),
  }),
  listMessages: defineChannel({
    request: requestCap(
      z.object({ threadId: runtimeIdSchema }).strict(),
      'A2A-message-list request'
    ),
    response: publicResponseSchema(
      z
        .object({
          thread: agentThreadSchema,
          messages: z.array(agentThreadMessageSchema).max(A2A_LIMITS.messagesPerThread),
          /** This pair's pending reply, or null when nothing is owed. */
          pending: agentThreadPendingReplySchema.nullable().default(null),
        })
        .strict()
    ),
  }),
  /**
   * The person opens a file a message handed over (L5-5b). Still read-only:
   * main asks the utility, which checks that THIS message carries exactly that
   * version and that the recipient's grant is live, then reads as the person.
   */
  readHandedOver: defineChannel({
    request: requestCap(
      z
        .object({
          messageId: runtimeIdSchema,
          artifactId: runtimeIdSchema,
          version: z.number().int().positive(),
          contentHash: z.string().regex(/^[0-9a-f]{64}$/u),
        })
        .strict(),
      'Handed-over read request'
    ),
    response: publicResponseSchema(handedOverContentSchema),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const a2aChannels: Readonly<typeof a2aChannelDefinitions> = a2aChannelDefinitions;
