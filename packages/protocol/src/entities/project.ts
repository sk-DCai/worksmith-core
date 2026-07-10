import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

/** A local project rooted at a filesystem path (ARCHITECTURE.md §11). */
export const projectSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  /** Absolute, server-resolved workspace root. */
  root: z.string().min(1),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});

export type Project = z.infer<typeof projectSchema>;
