import { z } from 'zod';
import {
  contentHashSchema,
  idSchema,
  isoTimestampSchema,
  nonnegativeSafeIntegerSchema,
} from './common.js';
import {
  folderManifestSchema,
  folderRelativePathSchema,
  folderVersionMetadataSchema,
} from './folder-artifact.js';

/**
 * Metadata for a file written into `outputs/<run-id>/` (ARCHITECTURE.md §11).
 * The bytes live on disk; the DB stores this reference.
 */
const fileArtifactRefSchema = z.object({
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
  kind: z.literal('file').optional(),
});

const folderArtifactRefSchema = fileArtifactRefSchema.extend({
  kind: z.literal('folder'),
  root: z.string().min(1),
  entry: folderRelativePathSchema,
  manifest: folderManifestSchema,
  rootHash: z.string().regex(/^[0-9a-f]{64}$/u),
});

function validateFolderReference(
  value: z.infer<typeof folderArtifactRefSchema>,
  context: z.RefinementCtx
) {
  const result = folderVersionMetadataSchema.safeParse({
    format: 'worksmith.folder.v1',
    entry: value.entry,
    manifest: value.manifest,
    rootHash: value.rootHash,
  });
  if (
    !result.success ||
    value.root !== value.path ||
    value.rootHash !== value.contentHash ||
    value.sizeBytes !== value.manifest.reduce((total, member) => total + member.size, 0)
  )
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent folder reference' });
}

export const artifactRefSchema = z.union([
  fileArtifactRefSchema,
  folderArtifactRefSchema.superRefine(validateFolderReference),
]);

/** Strict workspace manifests keep their existing unknown-key refusal for both variants. */
export const strictArtifactRefSchema = z.union([
  fileArtifactRefSchema.strict(),
  folderArtifactRefSchema.strict().superRefine(validateFolderReference),
]);

export type ArtifactRef = z.infer<typeof artifactRefSchema>;
