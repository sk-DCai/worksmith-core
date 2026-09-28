// Provenance: ported from revsmith memory/memory-store-port.ts; storage implementation deferred to W4.
import { memoryProvenanceKindSchema } from '@worksmith/protocol';
import { z } from 'zod';

import { nonnegativeSafeIntegerSchema } from '../shared/integer-schemas.js';
import { type MemoryScope, MemoryScopeSchema } from './scope.js';

export const MemoryTypeSchema = z.enum(['fact', 'preference', 'procedure', 'rule', 'context']);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

export const MemoryModalitySchema = z.enum([
  'fact',
  'decision',
  'hypothesis',
  'preference',
  'question',
  'opinion',
]);
export type MemoryModality = z.infer<typeof MemoryModalitySchema>;

export const MemoryItemSchema = z
  .object({
    id: z.string().min(1),
    scope: MemoryScopeSchema,
    type: MemoryTypeSchema,
    category: z.enum(['business', 'preferences', 'people']).nullable(),
    content: z.string(),
    source: z.string().nullable(),
    confidence: z.number().min(0).max(1),
    isActive: z.boolean(),
    createdAt: nonnegativeSafeIntegerSchema,
    updatedAt: nonnegativeSafeIntegerSchema,
    entity: z.string().nullable(),
    modality: MemoryModalitySchema,
    writtenBy: z.enum(['user', 'agent']),
    sourceConversationId: z.string().nullable(),
    pinnedByUser: z.boolean(),
    pinnedAt: nonnegativeSafeIntegerSchema.nullable(),
    lastConfirmedAt: nonnegativeSafeIntegerSchema,
    supersededAt: nonnegativeSafeIntegerSchema.nullable(),
    supersededBy: z.string().nullable(),
    /**
     * WHO authored this fact (§3.2-13) — the taint discriminator the digest
     * fences on. NOT to be confused with `sourceConversationId`, the soft deep
     * link back to where it was learned: one asks whose bytes these are, the
     * other asks where they were seen.
     *
     * Optional on the model, resolved at the store boundary. The store is the
     * one place with the whole picture — the stamped column for a row that has
     * one, and the documented fallback (`writtenBy === 'user' ⇒ taught`,
     * otherwise `derived`) for a draft written before this field existed — and a
     * required field here would have forced the same fallback into every
     * unrelated draft constructor, including ones this wave must not touch.
     */
    provenanceKind: memoryProvenanceKindSchema.optional(),
    /**
     * L8-4: the agent a PROJECT-scope fact was taught to, so its colleagues see
     * who noted it and its own memory view can list it. Absent on every other
     * row (an agent's own facts need no author: the scope already names it).
     */
    authorAgentId: z.string().min(1).optional(),
  })
  .strict();
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const MemoryItemDraftSchema = MemoryItemSchema.omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lastConfirmedAt: true,
  supersededAt: true,
  supersededBy: true,
});
export type MemoryItemDraft = z.infer<typeof MemoryItemDraftSchema>;

export const MemorySearchParamsSchema = z
  .object({
    query: z.string().default(''),
    type: MemoryTypeSchema.nullable().optional(),
    limit: z.number().int().positive().max(50).optional(),
  })
  .strict();
export type MemorySearchParams = z.infer<typeof MemorySearchParamsSchema>;

export interface ListByScopeOptions {
  readonly activeOnly?: boolean;
  readonly limit?: number;
}

export interface SupersedeResult {
  readonly superseded: MemoryItem;
  readonly replacement: MemoryItem;
}

export interface ReinforceOptions {
  /** Optional new confidence; when higher than the stored value it is adopted. */
  readonly confidence?: number;
}

export interface MemoryStorePort {
  getById(id: string): Promise<MemoryItem | null>;
  listByScope(scope: MemoryScope, options?: ListByScopeOptions): Promise<readonly MemoryItem[]>;
  search(scope: MemoryScope, params: MemorySearchParams): Promise<readonly MemoryItem[]>;
  write(item: MemoryItemDraft): Promise<MemoryItem>;
  supersede(id: string, replacement: MemoryItemDraft): Promise<SupersedeResult>;
  /**
   * Confirm an existing row without churning a new one: bump `lastConfirmedAt`
   * (and `updatedAt`) to `now`, optionally raising confidence. Never lowers a
   * stored confidence. Used by the write authority's `reinforce` classification.
   */
  reinforce(id: string, now: number, options?: ReinforceOptions): Promise<MemoryItem>;
  setActive(id: string, isActive: boolean): Promise<MemoryItem>;
  setPinned(id: string, pinnedByUser: boolean, now: number): Promise<MemoryItem>;
}
