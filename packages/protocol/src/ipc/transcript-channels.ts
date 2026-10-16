import { z } from 'zod';
import {
  agentTranscriptStateSchema,
  nonnegativeSafeIntegerSchema,
  TRANSCRIPT_LIMITS,
  transcriptAttachmentSchema,
  transcriptMessageViewSchema,
  transcriptReactionSchema,
  transcriptSearchHitSchema,
  transcriptThreadSummarySchema,
} from '../entities/index.js';
import {
  publicResponseSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  startRunAttachmentHandlesSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { conversationReadChannel } from './conversation-read-channel.js';
import { transcriptSaveChannels } from './transcript-save-channels.js';

/**
 * The `transcript` namespace — the two READS of the durable transcript
 * (implementation plan §7 W1 Contracts; transcript RFC C-34).
 *
 * Message bodies keep their closed runtime writer seams. W3 adds bounded
 * interaction mutations (reactions, read state, thread replies and attachment
 * imports) with purpose-built identities; no arbitrary renderer append exists.
 *
 * Declared here in W1a so the channel exists once, with one name, before W1b
 * moves two renderers and the room preview onto it — the same reason
 * `permissions.effectiveAccess` was declared with an empty projection in W0b.
 * Main answers `runtime_unavailable` until the read relay lands
 * (`transcript-surface-relays.ts`), which is the honest state of a route whose
 * far side is not installed.
 *
 * Both responses are the `{ok}` envelope: these terminate in the utility
 * process, so "the store is not reachable" is an ordinary answer here rather
 * than an exception a caller has to catch to tell apart from a refusal.
 */

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

const responseCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.responseBytes, label);

export const transcriptChannels = {
  ...transcriptSaveChannels,
  conversationState: conversationReadChannel,
  /**
   * One page of a conversation, keyed on the ORDINAL and nothing else (C-5).
   *
   * `beforeOrdinal` absent asks for the newest page; passing the ordinal the
   * previous page started at walks backwards ("Show earlier"). Never an offset
   * and never a timestamp: after the backfill, `created_at` is not monotone with
   * the ordinal (C-19), so a time-ordered page shuffles two old conversations
   * into each other, and an offset re-reads the same message twice as soon as
   * anything is appended between two pages.
   *
   * The response carries the transport cap, so a window of unusually large
   * bodies is trimmed to fit by the relay rather than failing to arrive — the
   * budget `boundedTaskTurnPage` already applies to task turns.
   */
  listWindow: defineChannel({
    request: requestCap(
      z
        .object({
          conversationId: runtimeIdSchema,
          beforeOrdinal: nonnegativeSafeIntegerSchema.nullable().default(null),
          limit: z
            .number()
            .int()
            .min(1)
            .max(TRANSCRIPT_LIMITS.windowPageMessages)
            .default(TRANSCRIPT_LIMITS.windowPageMessages),
        })
        .strict(),
      'Transcript-window request'
    ),
    response: publicResponseSchema(
      responseCap(
        z
          .object({
            /** Oldest-first, the order a transcript renders in. */
            messages: z
              .array(transcriptMessageViewSchema)
              .max(TRANSCRIPT_LIMITS.windowPageMessages),
            /** Whether an earlier page exists — what "Show earlier" is enabled by. */
            hasEarlier: z.boolean(),
          })
          .strict(),
        'Transcript-window response'
      )
    ),
  }),
  /**
   * One message by id — what a reply, a thread root, a compaction range and an
   * export manifest entry all address. Answers `not_found` rather than an empty
   * value, so a dangling reference is visible instead of rendering as a blank.
   */
  resolveMessage: defineChannel({
    request: requestCap(
      z.object({ messageId: runtimeIdSchema }).strict(),
      'Transcript-resolve request'
    ),
    response: publicResponseSchema(
      responseCap(
        z.object({ message: transcriptMessageViewSchema }).strict(),
        'Transcript-resolve response'
      )
    ),
  }),
  search: defineChannel({
    request: requestCap(
      z
        .object({
          query: z.string().trim().min(1).max(256),
          conversationId: runtimeIdSchema.nullable().default(null),
          limit: z.number().int().min(1).max(50).default(20),
        })
        .strict(),
      'Transcript-search request'
    ),
    response: publicResponseSchema(
      responseCap(
        z.object({ hits: z.array(transcriptSearchHitSchema).max(50) }).strict(),
        'Transcript-search response'
      )
    ),
  }),
  toggleReaction: defineChannel({
    request: requestCap(
      z.object({ messageId: runtimeIdSchema, emoji: z.string().min(1).max(32) }).strict(),
      'Transcript-reaction request'
    ),
    response: publicResponseSchema(
      z
        .object({
          selected: z.boolean(),
          reactions: z.array(transcriptReactionSchema).max(1_000),
        })
        .strict()
    ),
  }),
  getAgentState: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema }).strict(),
      'Agent-transcript-state request'
    ),
    response: publicResponseSchema(agentTranscriptStateSchema),
  }),
  setLastRead: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema, messageId: runtimeIdSchema }).strict(),
      'Transcript-last-read request'
    ),
    response: publicResponseSchema(agentTranscriptStateSchema),
  }),
  patchAgentState: defineChannel({
    request: requestCap(
      z
        .object({
          agentId: runtimeIdSchema,
          pinned: z.boolean().optional(),
          hidden: z.boolean().optional(),
        })
        .strict()
        .refine((value) => value.pinned !== undefined || value.hidden !== undefined, {
          message: 'At least one state field is required',
        }),
      'Agent-transcript-state patch'
    ),
    response: publicResponseSchema(agentTranscriptStateSchema),
  }),
  /**
   * Append a durable model-context boundary to one active agent transcript.
   *
   * This is deliberately narrower than an arbitrary message append: the
   * utility supplies the system-event body and identity, and the renderer may
   * choose only the agent plus an idempotency key. Human transcript rendering
   * and export retain the marker and all earlier messages; loadHistory alone
   * treats the newest marker as its lower bound.
   */
  compactAgentContext: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema, clientRequestId: runtimeIdSchema }).strict(),
      'Agent-context-compaction request'
    ),
    response: publicResponseSchema(
      z.object({ message: transcriptMessageViewSchema.nullable() }).strict()
    ),
  }),
  listThreads: defineChannel({
    request: requestCap(
      z
        .object({ agentId: runtimeIdSchema, limit: z.number().int().min(1).max(100).default(50) })
        .strict(),
      'Message-thread-list request'
    ),
    response: publicResponseSchema(
      responseCap(
        z.object({ threads: z.array(transcriptThreadSummarySchema).max(100) }).strict(),
        'Message-thread-list response'
      )
    ),
  }),
  appendThreadReply: defineChannel({
    request: requestCap(
      z
        .object({
          rootMessageId: runtimeIdSchema,
          replyToId: runtimeIdSchema.nullable().default(null),
          clientRequestId: runtimeIdSchema,
          text: z.string().trim().min(1).max(TRANSCRIPT_LIMITS.bodyBytes),
        })
        .strict(),
      'Message-thread-reply request'
    ),
    response: publicResponseSchema(z.object({ message: transcriptMessageViewSchema }).strict()),
  }),
  importAttachments: defineChannel({
    request: requestCap(
      z
        .object({
          runId: runtimeIdSchema,
          messageId: runtimeIdSchema.optional(),
          fileHandles: startRunAttachmentHandlesSchema,
        })
        .strict(),
      'Transcript-attachment import request'
    ),
    response: publicResponseSchema(
      responseCap(
        z
          .object({
            message: transcriptMessageViewSchema,
            attachments: z
              .array(transcriptAttachmentSchema)
              .max(TRANSCRIPT_LIMITS.attachmentsPerMessage),
          })
          .strict(),
        'Transcript-attachment import response'
      )
    ),
  }),
  resolveAttachment: defineChannel({
    request: requestCap(
      z.object({ artifactId: runtimeIdSchema }).strict(),
      'Transcript-attachment resolve request'
    ),
    response: publicResponseSchema(z.object({ available: z.boolean() }).strict()),
  }),
} as const;

/** Keep the large root map's declaration named instead of re-emitting this surface inline. */
export function withTranscriptChannels<Base extends object>(
  base: Base
): Base & { readonly transcript: typeof transcriptChannels } {
  return { ...base, transcript: transcriptChannels };
}
