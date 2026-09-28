import { z } from 'zod';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from '../entities/index.js';
import { boundedTextSchema, RUNTIME_LIMITS } from '../runtime/index.js';

/**
 * The wire shapes behind the `memory` namespace (W4 §D8–D10), lifted out of
 * `channel-map.ts` unchanged.
 *
 * They live here for one reason: `channel-map.ts` is on the line-ceiling
 * grandfather list at the size it was recorded, so a namespace added there has
 * to pay for itself. These schemas are the most self-contained block in the file
 * — five declarations used by one namespace and one field of another — which
 * makes them the seam that costs nothing to move.
 */

/**
 * The category a memory row belongs to on the "What ‹agent› knows" page (W4 §D9).
 * The wire mirrors the durable column, which is nullable: a row the agent captured
 * without a category classification travels as `null` and the page's fallback
 * classifier places it.
 */
export const memoryCategorySchema = z.enum(['business', 'preferences', 'people']);

/**
 * A memory row's lifecycle on the wire (W4 §D8). Derived by the utility adapter
 * from the durable row's `is_active`/`superseded_at` columns so the renderer never
 * reasons about the raw supersession chain: a live row is `active`, a soft-archived
 * row is `archived`, and a row a correction replaced is `superseded`.
 */
export const memoryItemStatusSchema = z.enum(['active', 'archived', 'superseded']);

/**
 * The soft deep-link a memory row carries back to the moment it was learned
 * (W4 §D10). No foreign key crosses into runs/tasks — provenance is advisory, so
 * every field past the conversation is optional and the renderer treats it as a
 * label, never a lookup key. The whole object is itself optional on the item: a
 * row a user typed on the page was never learned in a conversation, so it carries
 * no provenance at all.
 *
 * NOTE (W0b): this is the *deep link*, not the taint discriminator. WHO authored
 * a remembered fact is `memoryProvenanceKindSchema` (`taught | derived |
 * external`, entities/memory-provenance.ts) — a different question with a
 * different answer, kept apart on purpose.
 */
export const memoryItemDeepLinkSchema = z
  .object({
    conversationId: idSchema,
    messageId: idSchema.optional(),
    partId: idSchema.optional(),
  })
  .strict();

/**
 * One durable memory row as the "What ‹agent› knows" page reads it (W4 §D8). The
 * shape is the utility adapter's projection of the store row: epoch-millis columns
 * become ISO strings, the supersession chain collapses to a `status`, and only the
 * page-facing fields cross (scope internals, search text, and confidence stay in
 * the utility). `content` is byte-capped like every other free-text field.
 */
export const memoryItemSchema = z
  .object({
    id: idSchema,
    category: memoryCategorySchema.nullable(),
    content: boundedTextSchema(RUNTIME_LIMITS.textBytes),
    writtenBy: z.enum(['user', 'agent']),
    pinned: z.boolean(),
    provenance: memoryItemDeepLinkSchema.optional(),
    /**
     * L8-4: set when this fact is shared on a project, naming it, so the person
     * sees which facts the agent's colleagues on that project also recall.
     * Absent on the agent's own facts (and on every row read before L8-4).
     */
    sharedProject: z
      .object({ name: z.string().min(1).max(200) })
      .strict()
      .optional(),
    status: memoryItemStatusSchema,
    version: nonnegativeSafeIntegerSchema,
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
