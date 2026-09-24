import { createHash } from 'node:crypto';
import {
  compareFolderPaths,
  encodeFolderManifest,
  FOLDER_OUTPUT_LIMITS,
  type FolderManifestEntry,
  type FolderSelection,
  type FolderVersionMetadata,
  folderManifestEntrySchema,
  folderManifestSchema,
  folderSelectionSchema,
  folderVersionMetadataSchema,
  isAlwaysExcludedFolderName,
} from '@worksmith/protocol';

/** Exclusion is policy, never filesystem identity folding or URL decoding. */
export function folderMemberSelection(
  path: string,
  directory: boolean,
  selection: FolderSelection
): 'include' | 'traverse' | 'exclude' {
  const parts = path.split('/');
  if (parts.some(isAlwaysExcludedFolderName)) return 'exclude';
  if (!parts.some((part) => part.startsWith('.'))) return directory ? 'traverse' : 'include';
  if (!directory) return selection.includeDotfiles.includes(path) ? 'include' : 'exclude';
  return selection.includeDotfiles.some((file) => file.startsWith(`${path}/`))
    ? 'traverse'
    : 'exclude';
}

/** Produce one validated, immutable-by-value manifest; input order cannot affect its hash. */
export function buildFolderManifest(
  entries: readonly FolderManifestEntry[],
  rawSelection: unknown = {}
): FolderVersionMetadata {
  if (entries.length > FOLDER_OUTPUT_LIMITS.files)
    throw new TypeError('Folder file limit exceeded');
  const selection = folderSelectionSchema.parse(rawSelection);
  const rows = entries.map((entry) => folderManifestEntrySchema.parse(entry));
  rows.sort((left, right) => compareFolderPaths(left.path, right.path));
  const manifest = folderManifestSchema.parse(rows);
  const names = new Set(manifest.map((entry) => entry.path));
  if (
    selection.includeDotfiles.some((path) => !names.has(path)) ||
    manifest.some((entry) => folderMemberSelection(entry.path, false, selection) !== 'include')
  )
    throw new TypeError('Folder selection does not match captured members');
  return folderVersionMetadataSchema.parse({
    format: 'worksmith.folder.v1',
    entry: selection.entry,
    manifest,
    rootHash: createHash('sha256')
      .update(encodeFolderManifest(selection.entry, manifest), 'utf8')
      .digest('hex'),
  });
}

/** Verify retained metadata independently of source paths or the original selection request. */
export function verifyFolderManifest(raw: unknown): FolderVersionMetadata {
  const folder = folderVersionMetadataSchema.parse(raw);
  const hash = createHash('sha256')
    .update(encodeFolderManifest(folder.entry, folder.manifest), 'utf8')
    .digest('hex');
  if (hash !== folder.rootHash) throw new TypeError('Folder manifest hash mismatch');
  return folder;
}
