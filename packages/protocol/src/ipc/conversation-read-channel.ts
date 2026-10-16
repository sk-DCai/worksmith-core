import { z } from 'zod';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';

/** Durable read state for bot chats and rooms; failed reads never become empty counts. */
export const conversationReadChannel = defineChannel({
  request: z
    .object({
      conversationId: runtimeIdSchema,
      action: z.enum(['get', 'mark_unread', 'mark_read']).default('get'),
      messageId: runtimeIdSchema.optional(),
    })
    .strict()
    .refine((value) => value.messageId === undefined || value.action === 'mark_read', {
      message: 'A message may only accompany a read acknowledgement',
    }),
  response: publicResponseSchema(
    z
      .object({
        conversationId: runtimeIdSchema,
        lastReadOrdinal: z.number().int().nonnegative().nullable(),
        newestOrdinal: z.number().int().nonnegative().nullable(),
        unreadCount: z.number().int().nonnegative(),
        markedUnread: z.boolean(),
      })
      .strict()
  ),
});
