import { z } from 'zod';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { requestCap, responseCap } from './channel-schemas.js';
import { memoryItemSchema } from './memory-channel-schemas.js';

const deleted = z
  .object({
    item: memoryItemSchema,
    restoreToken: runtimeIdSchema,
    deletedAt: z.string().datetime(),
  })
  .strict();
/** Forgotten items stay recoverable until explicitly emptied. Restore tokens guard each deletion cycle. */
export const memoryTrashChannel = defineChannel({
  request: requestCap(
    z.discriminatedUnion('action', [
      z.object({ action: z.literal('list'), agentId: runtimeIdSchema }).strict(),
      z
        .object({
          action: z.literal('delete'),
          itemId: runtimeIdSchema,
          version: z.number().int().nonnegative(),
        })
        .strict(),
      z
        .object({
          action: z.enum(['restore', 'empty']),
          itemId: runtimeIdSchema,
          restoreToken: runtimeIdSchema,
        })
        .strict(),
    ]),
    'Forgotten-memory request'
  ),
  response: publicResponseSchema(
    responseCap(
      z
        .object({
          deleted: z.array(deleted).max(1_000),
          item: memoryItemSchema.optional(),
          emptied: z.boolean().optional(),
        })
        .strict(),
      'Forgotten-memory response'
    )
  ),
});
