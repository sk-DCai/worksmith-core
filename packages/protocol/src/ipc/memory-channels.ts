import { z } from 'zod';
import { nonnegativeSafeIntegerSchema } from '../entities/index.js';
import {
  boundedTextSchema,
  publicResponseSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
} from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { requestCap, responseCap } from './channel-schemas.js';
import { memoryCategorySchema, memoryItemSchema } from './memory-channel-schemas.js';
import { memoryTrashChannel } from './memory-trash-channel.js';

/**
 * The "What ‹agent› knows" surface (W4 §D8). Every channel reads or writes the
 * memory tables through the utility (the single writer); main only proxies. A
 * user adding a row (`addItem`) creates it directly with `writtenBy:'user'` — a
 * user-supplied row never dedups away. A page edit (`updateItem`) updates the
 * record in place under an optimistic version guard, since a page edit is the
 * user correcting the record itself, not a conversational correction that
 * supersedes. Archive and pin also carry the version so a stale write conflicts
 * rather than clobbering. Changes are durable at once but reach a running
 * agent's context only the next time it starts a task (W4 §D6).
 */
const memoryChannelDefinitions = {
  trash: memoryTrashChannel,
  listForAgent: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema, includeArchived: z.boolean() }).strict(),
      'Memory-list request'
    ),
    response: responseCap(
      z.object({ items: z.array(memoryItemSchema).max(1_000) }).strict(),
      'Memory-list response'
    ),
  }),
  addItem: defineChannel({
    request: requestCap(
      z
        .object({
          agentId: runtimeIdSchema,
          category: memoryCategorySchema,
          content: boundedTextSchema(RUNTIME_LIMITS.textBytes),
        })
        .strict(),
      'Memory-add request'
    ),
    response: publicResponseSchema(z.object({ item: memoryItemSchema }).strict()),
  }),
  updateItem: defineChannel({
    request: requestCap(
      z
        .object({
          itemId: runtimeIdSchema,
          content: boundedTextSchema(RUNTIME_LIMITS.textBytes),
          version: nonnegativeSafeIntegerSchema,
        })
        .strict(),
      'Memory-update request'
    ),
    response: publicResponseSchema(z.object({ item: memoryItemSchema }).strict()),
  }),
  archiveItem: defineChannel({
    request: requestCap(
      z.object({ itemId: runtimeIdSchema, version: nonnegativeSafeIntegerSchema }).strict(),
      'Memory-archive request'
    ),
    response: publicResponseSchema(z.object({ item: memoryItemSchema }).strict()),
  }),
  pinItem: defineChannel({
    request: requestCap(
      z
        .object({
          itemId: runtimeIdSchema,
          pinned: z.boolean(),
          version: nonnegativeSafeIntegerSchema,
        })
        .strict(),
      'Memory-pin request'
    ),
    response: publicResponseSchema(z.object({ item: memoryItemSchema }).strict()),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const memoryChannels: Readonly<typeof memoryChannelDefinitions> = memoryChannelDefinitions;
