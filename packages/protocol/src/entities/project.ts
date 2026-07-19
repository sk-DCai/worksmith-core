import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

/** A local project rooted at a filesystem path (ARCHITECTURE.md §11). */
export const projectSchema = z
  .object({
    id: idSchema,
    name: z.string().min(1),
    /** Absolute, server-resolved workspace root. */
    root: z.string().min(1),
    /**
     * Git/remote-linked project — renders the folder-with-globe badge in the
     * sidebar (design-reference §01 §4: revsmith).
     */
    remote: z.boolean().default(false),
    /**
     * Hidden behind the "Show more" expander in the sidebar (design-reference
     * §01 §6). Overflow projects only appear after the user expands the list.
     */
    overflow: z.boolean().default(false),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();

export type Project = z.infer<typeof projectSchema>;
