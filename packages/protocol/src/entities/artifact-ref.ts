import { z } from 'zod';
import {
  contentHashSchema,
  idSchema,
  isoTimestampSchema,
  nonnegativeSafeIntegerSchema,
} from './common.js';

/**
 * Metadata for a file written into `outputs/<run-id>/` (ARCHITECTURE.md §11).
 * The bytes live on disk; the DB stores this reference.
 */
export const artifactRefSchema = z.object({
  id: idSchema,
  taskId: idSchema,
  /** Absolute path on disk. */
  path: z.string().min(1),
  /** Display name / basename. */
  name: z.string().min(1),
  /** MIME type where known. */
  mimeType: z.string().nullable(),
  sizeBytes: nonnegativeSafeIntegerSchema,
  contentHash: contentHashSchema,
  createdAt: isoTimestampSchema,
});

export type ArtifactRef = z.infer<typeof artifactRefSchema>;
