import { z } from 'zod';
import {
  nonnegativeSafeIntegerSchema,
  TRANSCRIPT_LIMITS,
  transcriptMessageViewSchema,
} from '../entities/index.js';
import {
  publicResponseSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { defineChannel } from './channel.js';

/**
 * The `transcript` namespace — the two READS of the durable transcript
 * (implementation plan §7 W1 Contracts; transcript RFC C-34).
 *
 * READ-ONLY, deliberately. Writes stay runtime-internal: the transcript is
 * appended by the composer seam, the settlement transaction and the turn loop,
 * each inside the transaction that already writes its own record, and a renderer
 * that could append would be a fifth writer with no natural key of its own.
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
} as const;
